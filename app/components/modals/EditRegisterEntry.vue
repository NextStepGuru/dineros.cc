<script setup lang="ts">
import type { FormSubmitEvent } from "@nuxt/ui";
import {
  handleError,
  formatAccountRegisters,
  formatCurrencyOptions,
} from "~/lib/utils";
import { buildSortedCategorySelectItems } from "~/lib/categorySelect";
import { roundToCents } from "~/lib/bankers-rounding";
import { registerEntrySchema } from "~/schema/zod";
import type { RegisterEntry } from "~/types/types";

export type ModalRegisterEntryProps = {
  title: string;
  description: string;
  callback: () => void | Promise<void>;
  cancel: () => void;
  registerEntry: RegisterEntry;
};

const state = reactive({
  isSaving: false,
  isDeleting: false,
  isClearing: false,
  isSkipping: false,
  isApplying: false,
  isSplitting: false,
  isUnsplitting: false,
  showApplySelection: false,
  isTransferMode: false,
});

const isDisabled = computed(() => {
  return (
    state.isSaving ||
    state.isDeleting ||
    state.isClearing ||
    state.isSkipping ||
    state.isSplitting ||
    state.isUnsplitting
  );
});

const toast = useToast();
const listStore = useListStore();
const form = ref<{ submit?: () => void } | null>(null);
const selectedApplyAccountRegisterId = ref<number>(0);
const selectedTransferAccountRegisterId = ref<number>(0);
const transferTargetDescription = ref<string>("");
const showDeleteConfirm = ref(false);

const { $api } = useNuxtApp();

const props = defineProps<ModalRegisterEntryProps>();

const formState = ref<RegisterEntry>(props.registerEntry);

type RegisterEntryPlaidPayload = {
  plaidJson: unknown;
  plaidId: string;
  updatedAt: string;
  isPending: boolean;
};

const modalTab = ref<"edit" | "plaid" | "split">("edit");
const plaidSyncLoading = ref(false);
const plaidSyncData = ref<RegisterEntryPlaidPayload | null>(null);
const plaidSyncFetchKey = ref<string | null>(null);

type SplitPart = {
  amount: number;
  description: string;
  categoryId: string | null;
};
const splitParts = ref<SplitPart[]>([]);

const hasPlaidEntry = computed(() => {
  const id = formState.value.id;
  const pid = formState.value.plaidId;
  return Boolean(id && pid != null && String(pid).trim() !== "");
});

const isPlaidTabActive = computed(
  () => hasPlaidEntry.value && modalTab.value === "plaid",
);

const plaidJsonText = computed(() => {
  const raw = plaidSyncData.value?.plaidJson;
  if (raw !== undefined && raw !== null) {
    try {
      return JSON.stringify(raw, null, 2);
    } catch {
      return String(raw);
    }
  }
  return "(no Plaid JSON stored)";
});

function resetPlaidSyncPanel() {
  modalTab.value = "edit";
  plaidSyncLoading.value = false;
  plaidSyncData.value = null;
  plaidSyncFetchKey.value = null;
  splitParts.value = [];
}

const moneyFormatter = new Intl.NumberFormat("en-US", formatCurrencyOptions);

function formatMoney(value: number) {
  return moneyFormatter.format(value ?? 0);
}

/** Two even parts (banker's rounding); the last part absorbs the rounding remainder. */
function initiateSplitParts() {
  const total = roundToCents(formState.value.amount ?? 0);
  const firstPart = roundToCents(total / 2);
  splitParts.value = [
    { amount: firstPart, description: "", categoryId: null },
    { amount: roundToCents(total - firstPart), description: "", categoryId: null },
  ];
}

function addSplitPart() {
  splitParts.value.push({ amount: 0, description: "", categoryId: null });
}

function removeSplitPart(index: number) {
  if (splitParts.value.length <= 2) return;
  splitParts.value.splice(index, 1);
}

/** Amount not yet assigned to a part; the Split button needs this to be exactly 0. */
const unallocatedAmount = computed(() => {
  const total = roundToCents(formState.value.amount ?? 0);
  const allocated = roundToCents(
    splitParts.value.reduce((sum, part) => sum + (part.amount || 0), 0),
  );
  return roundToCents(total - allocated);
});

const canSubmitSplit = computed(
  () =>
    splitParts.value.length >= 2 &&
    splitParts.value.every((part) => (part.amount || 0) !== 0) &&
    unallocatedAmount.value === 0,
);

async function submitSplit() {
  if (!canSubmitSplit.value) return;
  state.isSplitting = true;
  const response = await $api<{
    parentEntry: RegisterEntry;
    childEntries: RegisterEntry[];
    message: string;
  }>("/api/register-entry-split", {
    method: "post",
    body: {
      accountRegisterId: formState.value.accountRegisterId,
      entryId: formState.value.id,
      parts: splitParts.value.map((part) => ({
        amount: part.amount,
        description: part.description.trim() ? part.description.trim() : undefined,
        categoryId: part.categoryId,
      })),
    },
    onRequestError: () => {
      state.isSplitting = false;
    },
  }).catch((error) => handleError(error, toast));

  state.isSplitting = false;
  if (!response) {
    toast.add({
      color: "error",
      description: "Failed to split transaction.",
    });
    return;
  }

  toast.add({
    color: "success",
    description: `Transaction split into ${response.childEntries.length + 1} entries.`,
  });
  resetPlaidSyncPanel();
  await props.callback();
  props.cancel();
}

async function unsplitEntry() {
  state.isUnsplitting = true;
  const response = await $api("/api/register-entry-unsplit", {
    method: "post",
    body: {
      accountRegisterId: formState.value.accountRegisterId,
      entryId: formState.value.id,
    },
    onRequestError: () => {
      state.isUnsplitting = false;
    },
  }).catch((error) => handleError(error, toast));

  state.isUnsplitting = false;
  if (!response) {
    toast.add({
      color: "error",
      description: "Failed to undo the split.",
    });
    return;
  }

  toast.add({
    color: "success",
    description: "Split undone; original amount restored.",
  });
  resetPlaidSyncPanel();
  await props.callback();
  props.cancel();
}

async function loadPlaidSyncIfNeeded() {
  const id = formState.value.id;
  const accountRegisterId = formState.value.accountRegisterId;
  if (
    id === undefined ||
    id === "" ||
    formState.value.plaidId == null
  ) {
    return;
  }

  const key = `${id}:${accountRegisterId}`;
  if (plaidSyncFetchKey.value === key && plaidSyncData.value) return;

  plaidSyncLoading.value = true;
  plaidSyncData.value = null;
  try {
    const data = await $api<RegisterEntryPlaidPayload>(
      `/api/register-entry/${id}/plaid`,
      {
        query: { accountRegisterId },
      },
    ).catch((error) => handleError(error, toast));
    if (data) {
      plaidSyncData.value = data;
      plaidSyncFetchKey.value = key;
    }
  } finally {
    plaidSyncLoading.value = false;
  }
}

function selectPlaidTab() {
  modalTab.value = "plaid";
  void loadPlaidSyncIfNeeded();
}

function selectSplitTab() {
  if (modalTab.value === "split") {
    modalTab.value = "edit";
    return;
  }
  // Re-seed the even 2-part prefill whenever the tab is opened.
  initiateSplitParts();
  modalTab.value = "split";
}

async function copyPlaidJson() {
  try {
    await navigator.clipboard.writeText(plaidJsonText.value);
    toast.add({
      color: "success",
      description: "Plaid JSON copied to clipboard.",
    });
  } catch {
    toast.add({
      color: "error",
      description: "Could not copy to clipboard.",
    });
  }
}

const isNewEntry = computed(
  () => formState.value.id === undefined || formState.value.id === "",
);

const { todayISOString } = useToday();

/**
 * A projected occurrence no bank transaction has claimed yet. Once a Plaid
 * match (or manual apply) has made it actual, the row is a normal transaction:
 * editable, with Clear / Apply / Delete instead of "Skip this occurrence".
 */
const isFutureInstance = computed(
  () => formState.value.isProjected === true && !hasPlaidEntry.value,
);

/** Past recurrence rows: hide Skip Reoccurrence only (YYYY-MM-DD vs app "today"). */
const hideRecurrencePastSkip = computed(() => {
  if (formState.value.reoccurrenceId == null) return false;
  const day = formState.value.createdAt;
  if (day === "" || day == null) return false;
  return day < todayISOString.value;
});

/** Today/future forecast instance: Skip this occurrence (do not post it). */
const showSkipReoccurrence = computed(
  () =>
    Boolean(formState.value.id) &&
    formState.value.reoccurrenceId != null &&
    isFutureInstance.value &&
    !hideRecurrencePastSkip.value,
);

/** Posted rows: Clear / Apply / Delete. Hidden while Skip is the instance action. */
const showPostedEntryActions = computed(
  () =>
    Boolean(formState.value.id) &&
    (!isFutureInstance.value || formState.value.isPending) &&
    !showSkipReoccurrence.value,
);

/** Split is only offered for saved, Plaid-matched, actual transactions. */
const canSplitEntry = computed(
  () => hasPlaidEntry.value && formState.value.isProjected !== true,
);

/** Any member of a split group (Plaid entry or part) can undo the whole split. */
const showUnsplitAction = computed(
  () => Boolean(formState.value.id) && Boolean(formState.value.splitGroupId),
);

watch(props, () => {
  formState.value = {
    ...props.registerEntry,
  };
  // Reset transfer mode when props change
  state.isTransferMode = false;
  selectedTransferAccountRegisterId.value = 0;
  transferTargetDescription.value = "";
  resetPlaidSyncPanel();
});

const accountIdForEntry = computed(() => {
  const reg = listStore.getAccountRegisters.find(
    (r) => r.id === formState.value.accountRegisterId,
  );
  return reg?.accountId ?? null;
});

const categorySelectItems = computed(() => {
  const base = [{ id: null, name: "None", value: null, label: "None" }] as {
    id: string | null;
    name: string;
    value: string | null;
    label: string;
  }[];
  return [
    ...base,
    ...buildSortedCategorySelectItems(
      listStore.getCategories,
      accountIdForEntry.value,
    ),
  ];
});

async function handleSubmit({
  data: formData,
}: FormSubmitEvent<RegisterEntry>) {
  const onSuccess = props.callback;
  const onClose = props.cancel;
  state.isSaving = true;
  try {
    let responseData;

    // Handle transfer creation for new entries
    if (
      isNewEntry.value &&
      state.isTransferMode &&
      selectedTransferAccountRegisterId.value
    ) {
      responseData = await $api("/api/register-entry-transfer-create", {
        method: "POST",
        body: {
          sourceAccountRegisterId: formData.accountRegisterId,
          targetAccountRegisterId: selectedTransferAccountRegisterId.value,
          amount: Math.abs(formData.amount), // Ensure positive amount
          description: formData.description,
          targetDescription: transferTargetDescription.value || undefined,
          createdAt: formData.createdAt,
        },
        onRequestError: () => {
          state.isSaving = false;
        },
      }).catch((error) => handleError(error, toast));

      if (responseData) {
        await onSuccess();
        toast.add({
          color: "success",
          description: "Transfer created successfully.",
        });
        state.isSaving = false;
        onClose();
        return;
      }
      state.isSaving = false;
      toast.add({
        color: "error",
        description: "Failed to create transfer.",
      });
      return;
    }

    // Regular entry creation/update
    responseData = await $api("/api/register-entry", {
      method: "POST",
      body: formData,
      onRequestError: () => {
        state.isSaving = false;
      },
    }).catch((error) => handleError(error, toast));

    if (responseData) {
      const parsedData = registerEntrySchema.parse(responseData);
      formState.value = {
        ...parsedData,
        createdAt: new Date(parsedData.createdAt).toISOString(),
      } as RegisterEntry;

      await onSuccess();

      toast.add({
        color: "success",
        description: "Updated register entry successfully.",
      });
      state.isSaving = false;
      onClose();
      return;
    }
    state.isSaving = false;
    toast.add({
      color: "error",
      description: "Failed to update register entry.",
    });
  } catch (error) {
    toast.add({
      color: "error",
      description:
        error &&
        typeof error === "object" &&
        "message" in error &&
        typeof error.message === "string"
          ? error.message
          : "An error occurred during register entry update.",
    });
  }
  state.isSaving = false;
}

async function deleteRegisterEntry() {
  const onSuccess = props.callback;
  const onClose = props.cancel;
  state.isDeleting = true;
  const deleteEntry = await $api("/api/register-entry", {
    method: "DELETE",
    body: {
      registerEntryId: formState.value.id,
      accountRegisterId: formState.value.accountRegisterId,
    },
    onRequestError: () => {
      state.isDeleting = false;
    },
  }).catch((error) => handleError(error, toast));

  if (deleteEntry) {
    toast.add({
      color: "success",
      description: "Deleted register entry successfully.",
    });

    await onSuccess();

    state.isDeleting = false;
    showDeleteConfirm.value = false;
    onClose();
    return;
  }
  state.isDeleting = false;
  showDeleteConfirm.value = false;
  toast.add({
    color: "error",
    description: "Failed to delete register entry.",
  });
}

function confirmDelete() {
  showDeleteConfirm.value = true;
}

function cancelDeleteConfirmation() {
  showDeleteConfirm.value = false;
}

async function markAsCleared() {
  const onSuccess = props.callback;
  const onClose = props.cancel;
  state.isClearing = true;
  const isMarked = await $api("/api/register-entry", {
    method: "patch",
    body: {
      registerEntryId: formState.value.id,
      accountRegisterId: formState.value.accountRegisterId,
      isCleared: true,
    },
    onRequestError: () => {
      state.isClearing = false;
    },
  }).catch((error) => handleError(error, toast));

  if (isMarked) {
    toast.add({
      color: "success",
      description: "Marked as cleared successfully.",
    });

    await onSuccess();

    state.isClearing = false;
    onClose();
    return;
  }
  state.isClearing = false;
  toast.add({
    color: "error",
    description: "Failed to mark as cleared",
  });
}

async function markAsApplied() {
  const onSuccess = props.callback;
  state.isApplying = true;

  const targetAccountRegisterId =
    selectedApplyAccountRegisterId.value || formState.value.accountRegisterId;
  const isTransfer =
    targetAccountRegisterId !== formState.value.accountRegisterId;

  const endpoint = isTransfer
    ? "/api/register-entry-transfer"
    : "/api/register-entry-applied";

  const applied = await $api(endpoint, {
    method: "post",
    body: {
      registerEntryId: formState.value.id,
      accountRegisterId: formState.value.accountRegisterId,
      targetAccountRegisterId: isTransfer ? targetAccountRegisterId : undefined,
    },
    onRequestError: () => {
      state.isApplying = false;
    },
  }).catch((error) => handleError(error, toast));

  if (applied) {
    toast.add({
      color: "success",
      description: isTransfer
        ? "Transferred successfully."
        : "Marked as cleared successfully.",
    });

    await listStore.fetchLists();
    await onSuccess();
    state.isApplying = false;
    state.showApplySelection = false;
    return;
  }

  state.isApplying = false;
  toast.add({
    color: "error",
    description: isTransfer
      ? "Transfer failed."
      : "Failed to apply payment.",
  });
}

function initiateApply() {
  if (listStore.getAccountRegisters.length > 1) {
    selectedApplyAccountRegisterId.value = formState.value.accountRegisterId;
    state.showApplySelection = true;
  } else {
    markAsApplied();
  }
}

function cancelApplySelection() {
  state.showApplySelection = false;
  selectedApplyAccountRegisterId.value = 0;
}

function toggleTransferMode() {
  state.isTransferMode = !state.isTransferMode;
  if (state.isTransferMode) {
    // Set default target account (first available account that's not current)
    if (transferDestinationAccounts.value.length > 0) {
      selectedTransferAccountRegisterId.value =
        transferDestinationAccounts.value[0].id;
    }
  } else {
    selectedTransferAccountRegisterId.value = 0;
    transferTargetDescription.value = "";
  }
}

async function skipRegisterEntry() {
  const onSuccess = props.callback;
  const onClose = props.cancel;
  state.isSkipping = true;
  const isSkipped = await $api("/api/register-entry-skip", {
    method: "post",
    body: {
      registerEntryId: formState.value.id,
      accountRegisterId: formState.value.accountRegisterId,
    },
    onRequestError: () => {
      state.isSkipping = false;
    },
  }).catch((error) => handleError(error, toast));

  if (isSkipped) {
    toast.add({
      color: "success",
      description: "Skipped register entry successfully.",
    });

    await onSuccess();

    listStore.fetchLists();
    state.isSkipping = false;
    onClose();
    return;
  }

  state.isSkipping = false;
  toast.add({
    color: "error",
    description: "Failed to skip register entry",
  });
}

function canSubmitRegularEdit(): boolean {
  if (isDisabled.value || isPlaidTabActive.value || showDeleteConfirm.value) {
    return false;
  }
  const transferMissingTarget =
    state.isTransferMode &&
    isNewEntry.value &&
    selectedTransferAccountRegisterId.value === 0;
  if (transferMissingTarget) {
    return false;
  }
  return true;
}

defineShortcuts({
  enter: () => {
    if (state.showApplySelection) {
      const canApplyNow =
        state.isApplying !== true &&
        selectedApplyAccountRegisterId.value !== 0;
      if (canApplyNow) {
        void markAsApplied();
      }
      return;
    }
    if (canSubmitRegularEdit()) {
      form.value?.submit?.();
    }
  },
  escape: () => {
    if (isDisabled.value) return;
    if (showDeleteConfirm.value) {
      cancelDeleteConfirmation();
      return;
    }
    if (state.showApplySelection) {
      cancelApplySelection();
      return;
    }
    props.cancel();
  },
});

// Add helper function to format account registers for selection
const formatAccountRegistersForSelection = computed(() => {
  return formatAccountRegisters(listStore.getAccountRegisters).map(
    (register) => ({
      id: register.id,
      name: register.name,
      label: register.name,
      value: register.id,
    }),
  );
});

// Available transfer destination accounts (excluding current account)
const transferDestinationAccounts = computed(() => {
  return formatAccountRegistersForSelection.value.filter(
    (account) => account.id !== formState.value.accountRegisterId,
  );
});
</script>

<template lang="pug">
UModal(title="Edit Register Entry" description="Edit Register Entry" class="modal-mobile-fullscreen")
  template(#body)
    // Apply Account Selection
    div(v-if="state.showApplySelection" class="space-y-4")
      h3(class="text-lg font-semibold") Apply Transaction To Account
      p(class="text-sm frog-text-muted")
        | Select which account register to apply this transaction to:
      p(class="text-sm font-medium")
        | Transaction: {{ formState.description }} ({{ new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(formState.amount) }})

      UFormField(label="Target Account Register")
        USelect(
          v-model="selectedApplyAccountRegisterId"
          :items="formatAccountRegistersForSelection"
          value-key="id"
          label-key="label"
          placeholder="Select account register"
          class="w-full")

      div(class="text-xs frog-text-muted mt-2")
        p(v-if="selectedApplyAccountRegisterId === formState.accountRegisterId")
          | ✓ This will apply the transaction to the current account (standard behavior)
        p(v-else-if="selectedApplyAccountRegisterId")
          | ⚠️ This will create a transfer: the inverse amount will be applied to the selected account and this entry will be marked as cleared

    div(v-else class="space-y-4")
      // Tab bar (Plaid-linked saved entries only)
      div(v-if="hasPlaidEntry" class="flex flex-wrap gap-2")
        UButton(
          size="sm"
          :variant="modalTab === 'edit' ? 'solid' : 'outline'"
          @click="modalTab = 'edit'"
          class="cursor-pointer"
        ) Edit
        UButton(
          size="sm"
          :variant="modalTab === 'plaid' ? 'solid' : 'outline'"
          @click="selectPlaidTab"
          class="cursor-pointer"
        ) Plaid sync
        UButton(
          v-if="canSplitEntry"
          size="sm"
          :variant="modalTab === 'split' ? 'solid' : 'outline'"
          @click="selectSplitTab"
          class="cursor-pointer"
        ) Split

      // Split editor: divide the Plaid amount into parts that sum exactly
      div(v-if="canSplitEntry && modalTab === 'split'" class="space-y-3")
        p(class="text-xs frog-text-muted")
          | Divide this transaction into parts that add up to its exact amount. The first part stays on the Plaid-matched entry; the rest become separate entries with the same date. Future Plaid syncs keep the bank transaction linked but will not overwrite the split amounts.

        div(class="space-y-2")
          div(v-for="(part, index) in splitParts" :key="index" class="flex flex-wrap gap-2 items-center")
            span(class="text-xs frog-text-muted w-14 shrink-0") Part {{ index + 1 }}
            UInputNumber(
              v-model="part.amount"
              :format-options="formatCurrencyOptions"
              :step="0.01"
              class="w-36")
            UInput(
              v-model="part.description"
              type="text"
              placeholder="Description (optional)"
              class="flex-1 min-w-40")
            USelectMenu(
              v-model="part.categoryId"
              :items="categorySelectItems"
              value-key="value"
              label-key="label"
              :filter-fields="['label', 'name']"
              placeholder="Same category"
              class="w-44")

        div(class="flex flex-wrap gap-2 items-center")
          UButton(
            size="sm"
            variant="outline"
            @click="addSplitPart"
            class="cursor-pointer"
          ) Add part
          UButton(
            v-if="splitParts.length > 2"
            size="sm"
            variant="ghost"
            color="error"
            @click="removeSplitPart(splitParts.length - 1)"
            class="cursor-pointer"
          ) Remove last
          span(class="text-xs" :class="unallocatedAmount === 0 ? 'frog-text-muted' : 'text-error'")
            | Unallocated: {{ formatMoney(unallocatedAmount) }}

        UButton(
          color="primary"
          :loading="state.isSplitting"
          :disabled="!canSubmitSplit"
          @click="submitSplit"
          class="cursor-pointer"
        ) Split transaction

      // Plaid payload (lazy-loaded)
      div(v-if="hasPlaidEntry && modalTab === 'plaid'" class="space-y-3")

        p(class="text-xs frog-text-muted")
          | Last synced payload from Plaid for this entry. Edited description, category, or amount here may differ until the next sync updates this snapshot.

        div(class="flex flex-wrap gap-2 items-center")
          span(v-if="plaidSyncData" class="text-xs frog-text-muted")
            | Updated {{ plaidSyncData.updatedAt }} · pending (Plaid): {{ plaidSyncData.isPending }}
          UButton(
            size="sm"
            variant="outline"
            @click="copyPlaidJson"
            :disabled="plaidSyncLoading || !plaidSyncData"
            class="cursor-pointer"
          ) Copy JSON

        div(v-if="plaidSyncLoading" class="text-sm frog-text-muted") Loading Plaid data…

        pre(
          v-else
          class="code-block") {{ plaidJsonText }}

      // Regular Edit Form
      UForm(
        v-if="!hasPlaidEntry || modalTab === 'edit'"
        class="space-y-4"
        @submit.prevent="handleSubmit"
        :state="formState"
        @error="handleError($event, toast)"
        :disabled="isDisabled"
        ref="form")

        // Transfer Mode Toggle (only for new entries)
        div(v-if="isNewEntry" class="debug-panel")
          p(class="text-xs frog-text-muted") Debug: isNewEntry = {{ isNewEntry }}, id = {{ formState.id }}
          UCheckbox(v-model="state.isTransferMode" @change="toggleTransferMode")
          label(class="text-sm font-medium cursor-pointer" @click="toggleTransferMode") Create Transfer Between Accounts

        // Transfer Mode Info
        div(v-if="state.isTransferMode && isNewEntry" class="p-3 section-callout section-callout--info")
          p(class="callout-text-info mb-2")
            | Transfer mode creates two entries: money going out of this account and money going into the destination account.
          p(class="callout-text-info-sub")
            | The amount will be deducted from the current account and added to the destination account.

        UFormField(label="Description" name="description")
          UInput(v-model="formState.description" type="text" id="description" class="w-full" :disabled="isFutureInstance")

        UFormField(label="Category" name="categoryId")
          USelectMenu(
            v-model="formState.categoryId"
            :items="categorySelectItems"
            value-key="value"
            label-key="label"
            :filter-fields="['label', 'name']"
            placeholder="None"
            class="w-full"
            :disabled="isFutureInstance")

        // Transfer destination and description (only in transfer mode for new entries)
        div(v-if="state.isTransferMode && isNewEntry" class="space-y-4")
          UFormField(label="Destination Account")
            USelect(
              v-model="selectedTransferAccountRegisterId"
              :items="transferDestinationAccounts"
              value-key="id"
              label-key="label"
              placeholder="Select destination account"
              class="w-full")

          UFormField(label="Destination Description (Optional)")
            UInput(
              v-model="transferTargetDescription"
              type="text"
              placeholder="Leave empty to auto-generate"
              class="w-full")

          div(class="text-xs frog-text-muted")
            p(v-if="!transferTargetDescription")
              | Auto-generated: "Transfer from {{ listStore.getAccountRegisters.find(a => a.id === formState.accountRegisterId)?.name }}"

        .flex.space-x-4
          UFormField(label="Amount" name="amount")
            UInputNumber(
              v-model="formState.amount"
              :format-options="formatCurrencyOptions"
              :step="0.01"
              id="amount"
              class="w-full"
              :disabled="isFutureInstance")
          UFormField(label="Entry At" name="createdAt" class="flex-1")
            UInput(v-model="formState.createdAt" type="date" class="w-full" :disabled="isFutureInstance")

  template(#footer)
    // Apply Selection Footer
    div(v-if="state.showApplySelection" class="modal-action-bar modal-action-bar--between")
      UButton(
        color="primary"
        @click="markAsApplied"
        :loading="state.isApplying"
        :disabled="!selectedApplyAccountRegisterId || state.isApplying"
        class="modal-action-button"
      ) Confirm Apply
      UButton(
        @click="cancelApplySelection"
        color="neutral"
        :disabled="state.isApplying"
        class="modal-action-button"
      ) Cancel

    // Regular Action Footer
    div(v-else class="w-full")
      div(
        v-if="showDeleteConfirm"
        class="mb-3 p-3 rounded-md border border-error/30 bg-error/10 text-sm")
        p(class="mb-2") Are you sure you want to delete this register entry? This action cannot be undone.
        div(class="modal-action-group")
          UButton(
            color="error"
            @click="deleteRegisterEntry"
            :loading="state.isDeleting"
            :disabled="isDisabled || isPlaidTabActive"
            class="modal-action-button"
          ) Confirm delete
          UButton(
            color="neutral"
            @click="cancelDeleteConfirmation"
            :disabled="state.isDeleting"
            class="modal-action-button"
          ) Cancel
      div(class="modal-action-bar modal-action-bar--between")
        div(class="modal-action-group")
          UButton(
            color="primary"
            @click.prevent="form?.submit()"
            :loading="state.isSaving"
            :disabled="isDisabled || isPlaidTabActive || (state.isTransferMode && isNewEntry && !selectedTransferAccountRegisterId)"
            class="modal-action-button"
          ) {{ state.isTransferMode && isNewEntry ? 'Create Transfer' : 'Save' }}
          UButton(
            color="info"
            v-if="showPostedEntryActions"
            @click="markAsCleared"
            :loading="state.isClearing"
            :disabled="isDisabled || isPlaidTabActive"
            class="modal-action-button"
          ) Clear
          UButton(
            color="secondary"
            v-if="showPostedEntryActions"
            @click="initiateApply"
            :loading="state.isApplying"
            :disabled="isDisabled || isPlaidTabActive"
            class="modal-action-button"
          ) Apply
          UButton(
            color="error"
            @click="confirmDelete"
            :loading="state.isDeleting"
            :disabled="isDisabled || isPlaidTabActive || showDeleteConfirm"
            v-if="showPostedEntryActions"
            class="modal-action-button"
          ) Delete
          UButton(
            color="warning"
            @click="skipRegisterEntry"
            :loading="state.isSkipping"
            :disabled="isDisabled || isPlaidTabActive"
            class="modal-action-button"
            v-if="showSkipReoccurrence"
          ) Skip this occurrence
          UButton(
            color="warning"
            variant="outline"
            @click="unsplitEntry"
            :loading="state.isUnsplitting"
            :disabled="isDisabled || isPlaidTabActive"
            class="modal-action-button"
            v-if="showUnsplitAction"
          ) Unsplit
        UButton(@click="cancel" color="neutral" :disabled="isDisabled" class="modal-action-button") Close
</template>
