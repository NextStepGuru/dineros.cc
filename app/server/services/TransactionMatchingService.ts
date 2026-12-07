import type {
  AccountRegister,
  AccountType,
  PrismaClient,
  RegisterEntry,
} from "@prisma/client";
import type { Transaction } from "plaid";
import { log } from "~/server/logger";
import {
  collectNormalizedPlaidDescriptionAliases,
  normalizePlaidDescription,
} from "~/server/lib/normalizePlaidDescription";
import { dateTimeService } from "./forecast/DateTimeService";

export interface TransactionMatchResult {
  isMatched: boolean;
  existingEntry?: RegisterEntry;
  matchType?: "exact" | "fuzzy" | "reoccurrence" | "ai" | "none" | "skip";
}

export interface MatchOptions {
  enableFuzzyMatching?: boolean;
  fuzzyDayRange?: number;
  aliasDayRange?: number;
}

const DEFAULT_FUZZY_DAY_RANGE = 5;
const DEFAULT_ALIAS_DAY_RANGE = 14;

export type PlaidMatchType = "exact" | "fuzzy" | "reoccurrence" | "ai";

class TransactionMatchingService {
  db: PrismaClient;

  constructor(db: PrismaClient) {
    this.db = db;
  }

  /**
   * Checks if a transaction with the same plaidId already exists
   */
  private async findExistingPlaidTransaction(
    transaction: Transaction,
    accountRegisterId: number,
  ): Promise<RegisterEntry | null> {
    return await this.db.registerEntry.findFirst({
      where: {
        accountRegisterId,
        plaidId: transaction.transaction_id,
      },
    });
  }

  private async findAliasForTransaction(
    transaction: Transaction,
    accountRegisterId: number,
  ) {
    const normalizedNames = collectNormalizedPlaidDescriptionAliases(transaction);
    for (const normalizedName of normalizedNames) {
      const alias = await this.db.reoccurrencePlaidNameAlias.findUnique({
        where: {
          accountRegisterId_normalizedName: {
            accountRegisterId,
            normalizedName,
          },
        },
      });
      if (alias) return alias;
    }
    return null;
  }

  /**
   * Finds existing transactions by exact match (date and amount)
   */
  private async findExactTransactionMatch(
    transaction: Transaction,
    accountRegisterId: number,
    formattedAmount: number,
  ): Promise<RegisterEntry | null> {
    const dt = dateTimeService.parseInput(transaction.date);
    const dayStart = dateTimeService.startOfDay(dt).toDate();
    const dayEnd = dateTimeService
      .startOfDay(dateTimeService.add(1, "day", dt))
      .toDate();

    const candidates = await this.db.registerEntry.findMany({
      where: {
        accountRegisterId,
        amount: formattedAmount,
        createdAt: {
          gte: dayStart,
          lt: dayEnd,
        },
        plaidId: null,
        isBalanceEntry: false,
        splitGroupId: null,
      },
    });

    return this.pickClosestEntryCandidate(candidates, transaction);
  }

  /**
   * Finds existing transactions by fuzzy match (±N days, same amount)
   */
  private async findFuzzyTransactionMatch(
    transaction: Transaction,
    accountRegisterId: number,
    formattedAmount: number,
    dayRange: number = DEFAULT_FUZZY_DAY_RANGE,
  ): Promise<RegisterEntry | null> {
    const dt = dateTimeService.parseInput(transaction.date);
    const daysBefore = dateTimeService.subtract(dayRange, "day", dt).toDate();
    const daysAfter = dateTimeService.add(dayRange, "day", dt).toDate();

    const candidates = await this.db.registerEntry.findMany({
      where: {
        accountRegisterId,
        amount: formattedAmount,
        createdAt: {
          gte: daysBefore,
          lte: daysAfter,
        },
        plaidId: null,
        isBalanceEntry: false,
        splitGroupId: null,
      },
    });

    return this.pickClosestEntryCandidate(candidates, transaction);
  }

  private pickClosestEntryCandidate(
    candidates: RegisterEntry[],
    transaction: Transaction,
  ): RegisterEntry | null {
    if (candidates.length === 0) return null;

    const txDate = dateTimeService.toDate(
      dateTimeService.parseInput(transaction.date),
    );
    const txMs = txDate.getTime();

    candidates.sort((a, b) => {
      const da = Math.abs(a.createdAt.getTime() - txMs);
      const db = Math.abs(b.createdAt.getTime() - txMs);
      if (da !== db) return da - db;
      if (a.isProjected !== b.isProjected) return a.isProjected ? -1 : 1;
      return 0;
    });

    return candidates[0] ?? null;
  }

  /**
   * Forecast / recurrence register line without Plaid yet, within date window.
   * Amount may differ (variable bills); bill expected ranges are preferred when set.
   */
  private async findReoccurrenceRegisterEntryMatch(
    transaction: Transaction,
    accountRegisterId: number,
    reoccurrenceId: number,
    dayRange: number,
  ): Promise<RegisterEntry | null> {
    const dt = dateTimeService.parseInput(transaction.date);
    const daysBefore = dateTimeService.subtract(dayRange, "day", dt).toDate();
    const daysAfter = dateTimeService.add(dayRange, "day", dt).toDate();
    const txDate = dateTimeService.toDate(dt);
    const txMs = txDate.getTime();

    const candidates = await this.db.registerEntry.findMany({
      where: {
        accountRegisterId,
        reoccurrenceId,
        plaidId: null,
        isBalanceEntry: false,
        splitGroupId: null,
        createdAt: {
          gte: daysBefore,
          lte: daysAfter,
        },
      },
    });

    if (candidates.length === 0) return null;

    const billProfile = await this.db.billProfile.findUnique({
      where: { reoccurrenceId },
      select: {
        expectedAmountLow: true,
        expectedAmountHigh: true,
      },
    });

    const low =
      billProfile?.expectedAmountLow != null
        ? Number(billProfile.expectedAmountLow)
        : null;
    const high =
      billProfile?.expectedAmountHigh != null
        ? Number(billProfile.expectedAmountHigh)
        : null;

    const inBillRange = (amount: RegisterEntry["amount"]) => {
      if (low == null && high == null) return true;
      const n = Math.abs(Number(amount));
      if (low != null && n < low) return false;
      if (high != null && n > high) return false;
      return true;
    };

    candidates.sort((a, b) => {
      const aIn = inBillRange(a.amount);
      const bIn = inBillRange(b.amount);
      if (aIn !== bIn) return aIn ? -1 : 1;
      const da = Math.abs(a.createdAt.getTime() - txMs);
      const db = Math.abs(b.createdAt.getTime() - txMs);
      if (da !== db) return da - db;
      if (a.isProjected !== b.isProjected) return a.isProjected ? -1 : 1;
      return 0;
    });

    return candidates[0] ?? null;
  }

  /** Best projected/manual line for a recurrence when AI returns reoccurrenceId only. */
  async findReoccurrenceEntryForLink(
    transaction: Transaction,
    accountRegisterId: number,
    reoccurrenceId: number,
    dayRange: number = DEFAULT_ALIAS_DAY_RANGE,
  ): Promise<RegisterEntry | null> {
    return this.findReoccurrenceRegisterEntryMatch(
      transaction,
      accountRegisterId,
      reoccurrenceId,
      dayRange,
    );
  }

  async upsertPlaidNameAliasesForReoccurrence(
    accountRegisterId: number,
    reoccurrenceId: number,
    sources: Array<Transaction | Record<string, unknown> | string | null | undefined>,
  ): Promise<void> {
    const normalizedNames = new Set<string>();
    for (const source of sources) {
      if (typeof source === "string") {
        const n = normalizePlaidDescription(source);
        if (n) normalizedNames.add(n);
        continue;
      }
      for (const alias of collectNormalizedPlaidDescriptionAliases(source)) {
        normalizedNames.add(alias);
      }
    }

    for (const normalizedName of normalizedNames) {
      await this.db.reoccurrencePlaidNameAlias.upsert({
        where: {
          accountRegisterId_normalizedName: {
            accountRegisterId,
            normalizedName,
          },
        },
        create: {
          accountRegisterId,
          normalizedName,
          reoccurrenceId,
        },
        update: {
          reoccurrenceId,
        },
      });
    }
  }

  /**
   * Matches a transaction against existing entries
   */
  async matchTransaction(
    transaction: Transaction,
    accountRegister: AccountRegister,
    accountType: AccountType,
    options: MatchOptions = {},
  ): Promise<TransactionMatchResult> {
    const {
      enableFuzzyMatching = true,
      fuzzyDayRange = DEFAULT_FUZZY_DAY_RANGE,
      aliasDayRange = DEFAULT_ALIAS_DAY_RANGE,
    } = options;

    const formattedAmount = accountType.isCredit
      ? transaction.amount
      : transaction.amount * -1;

    const existingPlaidTransaction = await this.findExistingPlaidTransaction(
      transaction,
      accountRegister.id,
    );

    if (existingPlaidTransaction) {
      log({
        message: `Plaid transaction already exists: ${transaction.name}`,
        data: {
          transactionId: transaction.transaction_id,
          existingEntryId: existingPlaidTransaction.id,
          accountRegisterId: accountRegister.id,
        },
        level: "debug",
      });

      return {
        isMatched: false,
        matchType: "skip",
      };
    }

    const alias = await this.findAliasForTransaction(
      transaction,
      accountRegister.id,
    );

    if (alias) {
      const recurrenceMatch = await this.findReoccurrenceRegisterEntryMatch(
        transaction,
        accountRegister.id,
        alias.reoccurrenceId,
        aliasDayRange,
      );

      if (recurrenceMatch) {
        log({
          message: `Reoccurrence alias match for transaction: ${transaction.name}`,
          data: {
            transactionId: transaction.transaction_id,
            existingEntryId: recurrenceMatch.id,
            reoccurrenceId: alias.reoccurrenceId,
            accountRegisterId: accountRegister.id,
          },
          level: "debug",
        });

        return {
          isMatched: true,
          existingEntry: recurrenceMatch,
          matchType: "reoccurrence",
        };
      }
    }

    const exactMatch = await this.findExactTransactionMatch(
      transaction,
      accountRegister.id,
      formattedAmount,
    );

    if (exactMatch) {
      log({
        message: `Exact match found for transaction: ${transaction.name}`,
        data: {
          transactionId: transaction.transaction_id,
          existingEntryId: exactMatch.id,
          accountRegisterId: accountRegister.id,
        },
        level: "debug",
      });

      return {
        isMatched: true,
        existingEntry: exactMatch,
        matchType: "exact",
      };
    }

    if (enableFuzzyMatching) {
      const fuzzyMatch = await this.findFuzzyTransactionMatch(
        transaction,
        accountRegister.id,
        formattedAmount,
        fuzzyDayRange,
      );

      if (fuzzyMatch) {
        log({
          message: `Fuzzy match found for transaction: ${transaction.name}`,
          data: {
            transactionId: transaction.transaction_id,
            existingEntryId: fuzzyMatch.id,
            accountRegisterId: accountRegister.id,
            dayRange: fuzzyDayRange,
          },
          level: "debug",
        });

        return {
          isMatched: true,
          existingEntry: fuzzyMatch,
          matchType: "fuzzy",
        };
      }
    }

    return {
      isMatched: false,
      matchType: "none",
    };
  }

  /**
   * Updates an existing transaction with Plaid data
   *
   * A matched entry is an actual bank transaction, so it stops being a
   * projected/future occurrence (isProjected: false) the moment Plaid claims it.
   * When the user split the entry, amountLocked protects the restructured
   * amount and date from being overwritten by the sync.
   */
  async updateExistingTransaction(
    existingEntry: RegisterEntry,
    transaction: Transaction,
    matchType: PlaidMatchType,
    accountType: AccountType,
  ): Promise<RegisterEntry> {
    const isPending = transaction.pending === true;
    const formattedAmount = accountType.isCredit
      ? transaction.amount
      : transaction.amount * -1;

    const pendingStateChanged =
      Boolean(existingEntry.isPending) !== isPending;

    const updateData: Record<string, unknown> = {
      plaidId: transaction.transaction_id,
      plaidJson: JSON.parse(JSON.stringify(transaction)),
      isPending,
      isProjected: false,
      isMatched: true,
      hasBalanceReCalc: true,
    };

    if (!existingEntry.amountLocked) {
      updateData.amount = formattedAmount;
    }

    if (
      !existingEntry.amountLocked &&
      (matchType === "fuzzy" ||
        matchType === "reoccurrence" ||
        matchType === "ai" ||
        pendingStateChanged)
    ) {
      updateData.createdAt = dateTimeService.toDate(
        dateTimeService.parseInput(transaction.date),
      );
    }

    return await this.db.registerEntry.update({
      where: { id: existingEntry.id },
      data: updateData,
    });
  }

  /**
   * Creates a new transaction entry
   */
  async createNewTransaction(
    transaction: Transaction,
    accountRegister: AccountRegister,
    accountType: AccountType,
    transactionData: Record<string, unknown>,
  ): Promise<RegisterEntry> {
    return await this.db.registerEntry.create({
      data: transactionData,
    });
  }

  /**
   * Remove register entries by Plaid transaction IDs (for Transactions Sync "removed").
   * Split parts left behind by a removed Plaid entry are removed with it.
   */
  async removePlaidTransactions(
    accountRegisterId: number,
    plaidTransactionIds: string[],
  ): Promise<number> {
    if (plaidTransactionIds.length === 0) return 0;
    const removedEntries = await this.db.registerEntry.findMany({
      where: {
        accountRegisterId,
        plaidId: { in: plaidTransactionIds },
      },
      select: { splitGroupId: true },
    });
    const splitGroupIds = removedEntries
      .map((entry) => entry.splitGroupId)
      .filter((id): id is string => id != null);

    const result = await this.db.registerEntry.deleteMany({
      where: {
        accountRegisterId,
        plaidId: { in: plaidTransactionIds },
      },
    });

    for (const splitGroupId of splitGroupIds) {
      await this.db.registerEntry.deleteMany({
        where: {
          accountRegisterId,
          splitGroupId,
          plaidId: null,
        },
      });
    }

    return result.count;
  }
}

export default TransactionMatchingService;
