import { createId } from "@paralleldrive/cuid2";
import { prisma as PrismaDb } from "~/server/clients/prismaClient";
import type { H3Event } from "h3";
import { createError } from "h3";
import { registerEntrySchema, registerEntrySplitSchema } from "~/schema/zod";
import { getUser } from "../lib/getUser";
import { addRecalculateJob } from "~/server/clients/queuesClient";
import { handleApiError } from "~/server/lib/handleApiError";
import { roundToCents } from "~/lib/bankers-rounding";

/**
 * Split a Plaid-matched entry into parts that sum to its exact amount.
 * The first part stays on the Plaid-matched entry itself; each following
 * part becomes an independent manual entry in the same register. The
 * Plaid entry gets amountLocked so the next sync cannot undo the split.
 */
export default defineEventHandler(async (event: H3Event) => {
  try {
    const body = await readBody(event);
    const { userId } = getUser(event);

    const { accountRegisterId, entryId, parts } =
      registerEntrySplitSchema.parse(body);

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
        include: {
          register: {
            select: {
              accountId: true,
            },
          },
        },
      })
      .catch(() => {
        throw createError({
          statusCode: 400,
          statusMessage: "User does not have permission to split entry",
        });
      });

    if (entry.isBalanceEntry) {
      throw createError({
        statusCode: 400,
        statusMessage: "Balance entries cannot be split",
      });
    }

    if (entry.isProjected) {
      throw createError({
        statusCode: 400,
        statusMessage:
          "Projected entries cannot be split before they are matched to a bank transaction",
      });
    }

    if (!entry.plaidId) {
      throw createError({
        statusCode: 400,
        statusMessage: "Only Plaid-matched transactions can be split",
      });
    }

    if (entry.splitGroupId) {
      throw createError({
        statusCode: 400,
        statusMessage: "This transaction is already part of a split",
      });
    }

    const parentAmount = roundToCents(entry.amount);
    const roundedParts = parts.map((part) => ({
      ...part,
      amount: roundToCents(part.amount),
    }));

    const partsSum = roundToCents(
      roundedParts.reduce((sum, part) => sum + part.amount, 0),
    );
    if (partsSum !== parentAmount) {
      throw createError({
        statusCode: 400,
        statusMessage: `Split parts must sum to the transaction amount exactly (off by ${Math.abs(
          roundToCents(partsSum - parentAmount),
        ).toFixed(2)})`,
      });
    }

    const parentIsNegative = parentAmount < 0;
    for (const part of roundedParts) {
      if (parentIsNegative !== part.amount < 0) {
        throw createError({
          statusCode: 400,
          statusMessage: "Split parts must have the same sign as the transaction",
        });
      }
    }

    const splitGroupId = createId();

    const [parent, ...childParts] = roundedParts;

    const created = await PrismaDb.$transaction(async (tx) => {
      const [updatedParent, ...children] = await Promise.all([
        tx.registerEntry.update({
          where: { id: entry.id },
          data: {
            amount: parent.amount,
            description: parent.description || entry.description,
            categoryId:
              parent.categoryId !== undefined
                ? parent.categoryId
                : entry.categoryId,
            categoryLocked: true,
            categorySource: "user",
            amountLocked: true,
            splitGroupId,
            hasBalanceReCalc: true,
          },
        }),
        ...childParts.map((part) =>
          tx.registerEntry.create({
            data: {
              id: createId(),
              accountRegisterId,
              description: part.description || entry.description,
              amount: part.amount,
              balance: 0,
              createdAt: entry.createdAt,
              typeId: entry.typeId,
              categoryId: part.categoryId ?? entry.categoryId,
              categoryLocked: true,
              categorySource: "user",
              isManualEntry: true,
              isProjected: false,
              isPending: entry.isPending,
              isCleared: entry.isCleared,
              isReconciled: entry.isReconciled,
              splitGroupId,
              hasBalanceReCalc: true,
            },
          }),
        ),
      ]);

      return { updatedParent, children };
    });

    addRecalculateJob({ accountId: entry.register.accountId });

    return {
      parentEntry: registerEntrySchema.parse(created.updatedParent),
      childEntries: created.children.map((child) =>
        registerEntrySchema.parse(child),
      ),
      splitGroupId,
      message: "Transaction split successfully.",
    };
  } catch (error) {
    handleApiError(error);

    throw error;
  }
});
