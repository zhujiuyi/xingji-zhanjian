create table sensitive_word (
  word_key text primary key,
  word text not null,
  updated_at bigint not null
);
