import { describe, it, expect, vi, beforeEach } from "vitest";
import TransactionMatchingService from "../TransactionMatchingService";
import type {
  AccountRegister,
  AccountType,
  RegisterEntry,
} from "~/types/test-types";
import type { Transaction } from "plaid";

// Mock dependencies
vi.mock("~/server/logger");

describe("TransactionMatchingService", () => {
  let transactionMatchingService: TransactionMatchingService;
  let mockDb: any;

  beforeEach(() => {
    vi.clearAllMocks();

    mockDb = {
      registerEntry: {
        findFirst: vi.fn(),
        findMany: vi.fn().mockResolvedValue([]),
        update: vi.fn(),
        create: vi.fn(),
      },
      reoccurrencePlaidNameAlias: {
        findUnique: vi.fn().mockResolvedValue(null),
      },
    };

    transactionMatchingService = new TransactionMatchingService(mockDb);
  });

  describe("matchTransaction", () => {
    it("should find exact match when date and amount match", async () => {
      const transaction: Transaction = {
        transaction_id: "test-id",
        amount: 100,
        name: "Test Transaction",
        date: "2024-01-01",
      } as Transaction;

      const accountRegister: AccountRegister = {
        id: 1,
        plaidId: "plaid-account-id",
      } as AccountRegister;

      const accountType: AccountType = {
        isCredit: false,
      } as AccountType;

      const existingEntry: RegisterEntry = {
        id: "existing-id",
        amount: -100,
        description: "Old Description",
        createdAt: new Date("2024-01-01T00:00:00.000Z"),
      } as unknown as RegisterEntry;

      mockDb.registerEntry.findFirst.mockResolvedValueOnce(null);
      mockDb.registerEntry.findMany.mockResolvedValueOnce([existingEntry]);

      const result = await transactionMatchingService.matchTransaction(
        transaction,
        accountRegister as any,
        accountType as any
      );

      expect(result.isMatched).toBe(true);
      expect(result.existingEntry).toBe(existingEntry);
      expect(result.matchType).toBe("exact");
      expect(mockDb.registerEntry.findMany).toHaveBeenNthCalledWith(1, {
        where: {
          accountRegisterId: 1,
          amount: -100,
          createdAt: {
            gte: expect.any(Date),
            lt: expect.any(Date),
          },
          plaidId: null,
          isBalanceEntry: false,
          splitGroupId: null,
        },
      });
    });

    it("should find fuzzy match when amount matches but date is off by several days", async () => {
      const transaction: Transaction = {
        transaction_id: "test-id",
        amount: 100,
        name: "Test Transaction",
        date: "2024-01-01",
      } as Transaction;

      const accountRegister: AccountRegister = {
        id: 1,
        plaidId: "plaid-account-id",
      } as AccountRegister;

      const accountType: AccountType = {
        isCredit: false,
      } as AccountType;

      const existingEntry: RegisterEntry = {
        id: "existing-id",
        amount: -100,
        description: "Old Description",
        createdAt: new Date("2024-01-05T00:00:00.000Z"), // 4 days later
      } as unknown as RegisterEntry;

      mockDb.registerEntry.findFirst.mockResolvedValueOnce(null);
      mockDb.registerEntry.findMany
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([existingEntry]);

      const result = await transactionMatchingService.matchTransaction(
        transaction,
        accountRegister as any,
        accountType as any
      );

      expect(result.isMatched).toBe(true);
      expect(result.existingEntry).toBe(existingEntry);
      expect(result.matchType).toBe("fuzzy");
    });

    it("should skip when transaction with same plaidId already exists", async () => {
      const transaction: Transaction = {
        transaction_id: "test-id",
        amount: 100,
        name: "Test Transaction",
        date: "2024-01-01",
      } as Transaction;

      const accountRegister: AccountRegister = {
        id: 1,
        plaidId: "plaid-account-id",
      } as AccountRegister;

      const accountType: AccountType = {
        isCredit: false,
      } as AccountType;

      const existingEntry: RegisterEntry = {
        id: "existing-id",
        plaidId: "test-id",
        amount: -100,
        description: "Existing Transaction",
      } as unknown as RegisterEntry;

      mockDb.registerEntry.findFirst.mockResolvedValue(existingEntry);

      const result = await transactionMatchingService.matchTransaction(
        transaction,
        accountRegister as any,
        accountType as any
      );

      expect(result.isMatched).toBe(false);
      expect(result.existingEntry).toBeUndefined();
      expect(result.matchType).toBe("skip");
    });

    it("should return no match when no existing transaction found", async () => {
      const transaction: Transaction = {
        transaction_id: "test-id",
        amount: 100,
        name: "Test Transaction",
        date: "2024-01-01",
      } as Transaction;

      const accountRegister: AccountRegister = {
        id: 1,
        plaidId: "plaid-account-id",
      } as AccountRegister;

      const accountType: AccountType = {
        isCredit: false,
      } as AccountType;

      mockDb.registerEntry.findFirst.mockResolvedValueOnce(null);
      mockDb.registerEntry.findMany
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([]);

      const result = await transactionMatchingService.matchTransaction(
        transaction,
        accountRegister as any,
        accountType as any
      );

      expect(result.isMatched).toBe(false);
      expect(result.existingEntry).toBeUndefined();
      expect(result.matchType).toBe("none");
    });

    it("should handle credit accounts correctly", async () => {
      const transaction: Transaction = {
        transaction_id: "test-id",
        amount: 100,
        name: "Test Transaction",
        date: "2024-01-01",
      } as Transaction;

      const accountRegister: AccountRegister = {
        id: 1,
        plaidId: "plaid-account-id",
      } as AccountRegister;

      const accountType: AccountType = {
        isCredit: true,
      } as AccountType;

      const existingEntry: RegisterEntry = {
        id: "existing-id",
        amount: 100, // Positive for credit accounts
        description: "Old Description",
        createdAt: new Date("2024-01-01T00:00:00.000Z"),
      } as RegisterEntry;

      mockDb.registerEntry.findFirst.mockResolvedValueOnce(null);
      mockDb.registerEntry.findMany.mockResolvedValueOnce([existingEntry]);

      const result = await transactionMatchingService.matchTransaction(
        transaction,
        accountRegister as any,
        accountType as any
      );

      expect(result.isMatched).toBe(true);
      expect(result.existingEntry).toBe(existingEntry);
      expect(result.matchType).toBe("exact");
      expect(mockDb.registerEntry.findMany).toHaveBeenNthCalledWith(1, {
        where: {
          accountRegisterId: 1,
          amount: 100, // Should be positive for credit accounts
          createdAt: {
            gte: expect.any(Date),
            lt: expect.any(Date),
          },
          plaidId: null,
          isBalanceEntry: false,
          splitGroupId: null,
        },
      });
    });

    it("should respect fuzzy matching options", async () => {
      const transaction: Transaction = {
        transaction_id: "test-id",
        amount: 100,
        name: "Test Transaction",
        date: "2024-01-01",
      } as Transaction;

      const accountRegister: AccountRegister = {
        id: 1,
        plaidId: "plaid-account-id",
      } as AccountRegister;

      const accountType: AccountType = {
        isCredit: false,
      } as AccountType;

      mockDb.registerEntry.findFirst.mockResolvedValueOnce(null);
      mockDb.registerEntry.findMany.mockResolvedValueOnce([]);

      const result = await transactionMatchingService.matchTransaction(
        transaction,
        accountRegister as any,
        accountType as any,
        { enableFuzzyMatching: false }
      );

      expect(result.isMatched).toBe(false);
      expect(result.matchType).toBe("none");
      expect(mockDb.registerEntry.findFirst).toHaveBeenCalledTimes(1);
      expect(mockDb.registerEntry.findMany).toHaveBeenCalledTimes(1);
    });

    it("should exclude entries with existing plaidId from all searches", async () => {
      const transaction: Transaction = {
        transaction_id: "test-id",
        amount: 100,
        name: "Test Transaction",
        date: "2024-01-01",
      } as Transaction;

      const accountRegister: AccountRegister = {
        id: 1,
        plaidId: "plaid-account-id",
      } as AccountRegister;

      const accountType: AccountType = {
        isCredit: false,
      } as AccountType;

      mockDb.registerEntry.findFirst.mockResolvedValueOnce(null);
      mockDb.registerEntry.findMany
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([]);

      const result = await transactionMatchingService.matchTransaction(
        transaction,
        accountRegister as any,
        accountType as any
      );

      expect(result.isMatched).toBe(false);
      expect(result.matchType).toBe("none");

      expect(mockDb.registerEntry.findFirst).toHaveBeenNthCalledWith(1, {
        where: {
          accountRegisterId: 1,
          plaidId: "test-id",
        },
      });

      expect(mockDb.registerEntry.findMany).toHaveBeenNthCalledWith(1, {
        where: {
          accountRegisterId: 1,
          amount: -100,
          createdAt: {
            gte: expect.any(Date),
            lt: expect.any(Date),
          },
          plaidId: null,
          isBalanceEntry: false,
          splitGroupId: null,
        },
      });

      expect(mockDb.registerEntry.findMany).toHaveBeenNthCalledWith(2, {
        where: {
          accountRegisterId: 1,
          amount: -100,
          createdAt: {
            gte: expect.any(Date),
            lte: expect.any(Date),
          },
          plaidId: null,
          isBalanceEntry: false,
          splitGroupId: null,
        },
      });
    });
  });

  describe("updateExistingTransaction", () => {
    it("should update transaction with Plaid data", async () => {
      const transaction: Transaction = {
        transaction_id: "test-id",
        amount: 100,
        name: "Updated Transaction Name",
        date: "2024-01-01",
      } as Transaction;

      const existingEntry: RegisterEntry = {
        id: "existing-id",
        amount: -100,
        description: "Old Description",
      } as RegisterEntry;

      const updatedEntry: RegisterEntry = {
        ...existingEntry,
        plaidId: "test-id",
        description: "Updated Transaction Name",
      } as RegisterEntry;

      mockDb.registerEntry.update.mockResolvedValue(updatedEntry);

      const accountType = { isCredit: false } as AccountType;

      const result = await transactionMatchingService.updateExistingTransaction(
        existingEntry as any,
        transaction,
        "exact",
        accountType
      );

      expect(result).toBe(updatedEntry);
      expect(mockDb.registerEntry.update).toHaveBeenCalledWith({
        where: { id: "existing-id" },
        data: {
          plaidId: "test-id",
          plaidJson: JSON.parse(JSON.stringify(transaction)),
          isPending: false,
          amount: -100,
          isProjected: false,
          isMatched: true,
          hasBalanceReCalc: true,
          // description is preserved, not updated
        },
      });
    });

    it("should update date for fuzzy matches", async () => {
      const transaction: Transaction = {
        transaction_id: "test-id",
        amount: 100,
        name: "Updated Transaction Name",
        date: "2024-01-01",
      } as Transaction;

      const existingEntry: RegisterEntry = {
        id: "existing-id",
        amount: -100,
        description: "Old Description",
        createdAt: new Date("2024-01-02T00:00:00.000Z"),
      } as RegisterEntry;

      const updatedEntry: RegisterEntry = {
        ...existingEntry,
        plaidId: "test-id",
        description: "Updated Transaction Name",
        createdAt: new Date("2024-01-01T00:00:00.000Z"),
      } as RegisterEntry;

      mockDb.registerEntry.update.mockResolvedValue(updatedEntry);

      const accountType = { isCredit: false } as AccountType;

      const result = await transactionMatchingService.updateExistingTransaction(
        existingEntry as any,
        transaction,
        "fuzzy",
        accountType
      );

      expect(result).toBe(updatedEntry);
      expect(mockDb.registerEntry.update).toHaveBeenCalledWith({
        where: { id: "existing-id" },
        data: {
          plaidId: "test-id",
          plaidJson: JSON.parse(JSON.stringify(transaction)),
          isPending: false,
          amount: -100,
          isProjected: false,
          isMatched: true,
          hasBalanceReCalc: true,
          // description is preserved, not updated
          createdAt: new Date("2024-01-01T00:00:00.000Z"),
        },
      });
    });

    it("should clear isProjected when a bank transaction claims a projected occurrence", async () => {
      const transaction: Transaction = {
        transaction_id: "test-id",
        amount: 100,
        name: "AT&T Wireless",
        date: "2024-01-01",
      } as Transaction;

      const projectedOccurrence: RegisterEntry = {
        id: "projected-occurrence-id",
        amount: -100,
        description: "AT&T Wireless",
        isProjected: true,
        isPending: false,
        createdAt: new Date("2024-01-01T00:00:00.000Z"),
      } as unknown as RegisterEntry;

      const updatedEntry = {
        ...projectedOccurrence,
        plaidId: "test-id",
        isProjected: false,
        isMatched: true,
      } as RegisterEntry;

      mockDb.registerEntry.update.mockResolvedValue(updatedEntry);

      const accountType = { isCredit: false } as AccountType;

      const result = await transactionMatchingService.updateExistingTransaction(
        projectedOccurrence as any,
        transaction,
        "reoccurrence",
        accountType
      );

      expect(result.isProjected).toBe(false);
      expect(mockDb.registerEntry.update).toHaveBeenCalledWith({
        where: { id: "projected-occurrence-id" },
        data: expect.objectContaining({
          isProjected: false,
          isMatched: true,
          amount: -100,
          createdAt: new Date("2024-01-01T00:00:00.000Z"),
        }),
      });
    });

    it("should not overwrite amount or date when the entry is amountLocked (user split)", async () => {
      const transaction: Transaction = {
        transaction_id: "test-id",
        amount: 100,
        name: "Updated Transaction Name",
        date: "2024-01-01",
      } as Transaction;

      const splitParent: RegisterEntry = {
        id: "split-parent-id",
        amount: -40,
        description: "Split part",
        amountLocked: true,
        splitGroupId: "split-group-1",
        isPending: false,
        createdAt: new Date("2023-12-31T00:00:00.000Z"),
      } as unknown as RegisterEntry;

      const updatedEntry = { ...splitParent, plaidId: "test-id" } as RegisterEntry;
      mockDb.registerEntry.update.mockResolvedValue(updatedEntry);

      const accountType = { isCredit: false } as AccountType;

      const result = await transactionMatchingService.updateExistingTransaction(
        splitParent as any,
        transaction,
        "fuzzy",
        accountType
      );

      expect(result).toBe(updatedEntry);
      const call = mockDb.registerEntry.update.mock.calls[0][0];
      expect(call.data.amount).toBeUndefined();
      expect(call.data.createdAt).toBeUndefined();
      // Plaid bookkeeping fields still refresh
      expect(call.data.plaidId).toBe("test-id");
      expect(call.data.isPending).toBe(false);
      expect(call.data.isProjected).toBe(false);
      expect(call.data.isMatched).toBe(true);
    });
  });

  describe("removePlaidTransactions", () => {
    beforeEach(() => {
      mockDb.registerEntry.deleteMany = vi.fn();
    });

    it("removes split parts along with their Plaid entry when the bank removes the transaction", async () => {
      mockDb.registerEntry.findMany.mockResolvedValueOnce([
        { splitGroupId: "group-1" },
        { splitGroupId: null },
      ]);
      mockDb.registerEntry.deleteMany
        .mockResolvedValueOnce({ count: 1 })
        .mockResolvedValueOnce({ count: 2 });

      const removed = await transactionMatchingService.removePlaidTransactions(
        7,
        ["tx-1"]
      );

      expect(removed).toBe(1);
      expect(mockDb.registerEntry.deleteMany).toHaveBeenCalledTimes(2);
      expect(mockDb.registerEntry.deleteMany).toHaveBeenNthCalledWith(1, {
        where: { accountRegisterId: 7, plaidId: { in: ["tx-1"] } },
      });
      expect(mockDb.registerEntry.deleteMany).toHaveBeenNthCalledWith(2, {
        where: { accountRegisterId: 7, splitGroupId: "group-1", plaidId: null },
      });
    });

    it("does not cascade when removed rows are not part of a split", async () => {
      mockDb.registerEntry.findMany.mockResolvedValueOnce([{ splitGroupId: null }]);
      mockDb.registerEntry.deleteMany.mockResolvedValueOnce({ count: 1 });

      const removed = await transactionMatchingService.removePlaidTransactions(
        7,
        ["tx-1"]
      );

      expect(removed).toBe(1);
      expect(mockDb.registerEntry.deleteMany).toHaveBeenCalledTimes(1);
    });
  });

  describe("createNewTransaction", () => {
    it("should create new transaction entry", async () => {
      const transaction: Transaction = {
        transaction_id: "test-id",
        amount: 100,
        name: "New Transaction",
        date: "2024-01-01",
      } as Transaction;

      const accountRegister: AccountRegister = {
        id: 1,
        plaidId: "plaid-account-id",
      } as AccountRegister;

      const accountType: AccountType = {
        isCredit: false,
      } as AccountType;

      const transactionData = {
        id: "new-id",
        accountRegisterId: 1,
        amount: -100,
        description: "New Transaction",
        plaidId: "test-id",
      };

      const newEntry: RegisterEntry = {
        ...transactionData,
      } as RegisterEntry;

      mockDb.registerEntry.create.mockResolvedValue(newEntry);

      const result = await transactionMatchingService.createNewTransaction(
        transaction,
        accountRegister as any,
        accountType as any,
        transactionData
      );

      expect(result).toBe(newEntry);
      expect(mockDb.registerEntry.create).toHaveBeenCalledWith({
        data: transactionData,
      });
    });
  });
});
