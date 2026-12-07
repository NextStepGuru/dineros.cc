import { prisma as PrismaDb } from "~/server/clients/prismaClient";
import type { H3Event } from "h3";
import { createError } from "h3";
import { registerEntrySchema, registerEntryUnsplitSchema } from "~/schema/zod";
import { getUser } from "../lib/getUser";
import { addRecalculateJob } from "~/server/clients/queuesClient";
import { handleApiError } from "~/server/lib/handleApiError";
import { dateTimeService } from "~/server/services/forecast";

/**
 * Undo a split: delete the split parts and restore the Plaid-matched entry's
 * original amount and date from its stored Plaid payload, so the entry is
 * whole again and the next sync keeps it in step with the bank.
 */
export default defineEventHandler(async (event: H3Event) => {
  try {
    const body = await readBody(event);
    const { userId } = getUser(event);

    const { accountRegisterId, entryId } = registerEntryUnsplitSchema.parse(body);

    const membershipWhere = {
      accountRegisterId,
      register: {
        account: {
          userAccounts: {
            some: {
              userId,
            },
          },
        },
      },
    };

    const entry = await PrismaDb.registerEntry
      .findFirstOrThrow({
        where: { id: entryId, ...membershipWhere },
        select: { id: true, splitGroupId: true },
      })
      .catch(() => {
        throw createError({
          statusCode: 400,
          statusMessage: "User does not have permission to unsplit entry",
        });
      });

    if (!entry.splitGroupId) {
      throw createError({
        statusCode: 400,
        statusMessage: "This transaction is not part of a split",
      });
    }

    const groupMembers = await PrismaDb.registerEntry.findMany({
      where: { accountRegisterId, splitGroupId: entry.splitGroupId },
      include: {
        register: {
          select: {
            accountId: true,
            type: { select: { isCredit: true } },
          },
        },
      },
    });

    const parent = groupMembers.find((member) => member.plaidId != null);
    if (!parent) {
      throw createError({
        statusCode: 400,
        statusMessage:
          "The Plaid transaction for this split is gone; the split cannot be undone automatically",
      });
    }

    const childrenIds = groupMembers
      .filter((member) => member.id !== parent.id)
      .map((member) => member.id);

    // Restore the pre-split state from the stored Plaid payload: register-sign
    // amount (same flip as PlaidSyncService.formatTransactionData) and the
    // bank's transaction date.
    const plaidTransaction = parent.plaidJson as {
      amount?: number;
      date?: string;
    } | null;
    if (!plaidTransaction || typeof plaidTransaction.amount !== "number") {
      throw createError({
        statusCode: 400,
        statusMessage: "Stored Plaid data is missing; cannot restore the original amount",
      });
    }
    const originalAmount = parent.register.type.isCredit
      ? plaidTransaction.amount
      : plaidTransaction.amount * -1;
    const originalDate = plaidTransaction.date
      ? dateTimeService.toDate(dateTimeService.parseInput(plaidTransaction.date))
      : parent.createdAt;

    const restoredParent = await PrismaDb.$transaction(async (tx) => {
      if (childrenIds.length > 0) {
        await tx.registerEntry.deleteMany({
          where: { id: { in: childrenIds } },
        });
      }

      return await tx.registerEntry.update({
        where: { id: parent.id },
        data: {
          amount: originalAmount,
          createdAt: originalDate,
          amountLocked: false,
          splitGroupId: null,
          hasBalanceReCalc: true,
        },
      });
    });

    addRecalculateJob({ accountId: parent.register.accountId });

    return {
      parentEntry: registerEntrySchema.parse(restoredParent),
      removedEntryIds: childrenIds,
      message: "Transaction split undone.",
    };
  } catch (error) {
    handleApiError(error);

    throw error;
  }
});
