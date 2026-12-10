alter table game_mail drop constraint game_mail_kind_check;
alter table game_mail add constraint game_mail_kind_check check(kind in ('player','offlineChat','system'));
