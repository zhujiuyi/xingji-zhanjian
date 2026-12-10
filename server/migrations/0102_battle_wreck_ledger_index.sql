create index item_ledger_wreck_in on item_ledger(to_loc) where delta > 0 and to_loc like 'wreck:%';
