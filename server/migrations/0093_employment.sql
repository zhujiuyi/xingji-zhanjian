create index contract_employment_due on contract (due_at,id) where type='employment' and status='accepted';
