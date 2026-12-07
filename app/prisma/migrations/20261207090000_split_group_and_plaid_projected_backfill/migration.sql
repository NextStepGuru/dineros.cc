-- Split support: amountLocked protects a user-split amount from the next Plaid
-- sync overwrite; splitGroupId links the Plaid entry a split was created from
-- with its split parts.
ALTER TABLE `register_entry` ADD COLUMN `amount_locked` BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN `split_group_id` VARCHAR(64) NULL;

CREATE INDEX `register_entry_split_group_id_idx` ON `register_entry`(`split_group_id`);

-- Backfill: a Plaid-matched entry is an actual bank transaction, not a forecast
-- occurrence. Rows claimed by a Plaid match kept is_projected = 1, which made
-- them behave like future items (skip-only, locked form fields). has_balance_re_calc = 1
-- so the balance recalculation job re-derives register balances now that these
-- rows count as real money.
UPDATE `register_entry` SET `is_projected` = false, `is_matched` = true, `has_balance_re_calc` = true
WHERE `plaid_id_hash` IS NOT NULL AND `is_projected` = true;
