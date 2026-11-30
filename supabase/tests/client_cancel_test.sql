-- pgTAP: клиент отменяет свою заявку (30.11).
--
-- Отменить можно только свою, «Принятую», поданную самим клиентом и без
-- оплаченных частей — условие стоит в самом delete, поэтому заявку, которую
-- бухгалтер успел взять в работу, отмена не тронет. Удаление пишется в журнал
-- с ролью anon — по ней notify-payment отличает отмену клиентом от удаления
-- бухгалтером. И вебхук на удаление копируется с «notify-payment» без
-- секретов в коде (sync_delete_webhook).
begin;
select plan(17);

insert into auth.users (id) values ('0000c001-0000-0000-0000-00000000c001');
insert into staff (id, name, is_admin) values ('0000c001-0000-0000-0000-00000000c001', 'Бухгалтер', false);

insert into clients (id, name, token) values
  ('c0000000-0000-0000-0000-00000000000a', 'Своя фирма',  'tokCancelA'),
  ('c0000000-0000-0000-0000-00000000000b', 'Чужая фирма', 'tokCancelB');

insert into payments (id, client, client_id, payee, amount, due, recurrence, status, created_at, created_by_staff, paid_amount, parts) values
  ('cx-new',   'Своя фирма',  'c0000000-0000-0000-0000-00000000000a', 'Поставщик',   100, current_date, 'once', 'new',         now(), null, 0, '[]'),
  ('cx-work',  'Своя фирма',  'c0000000-0000-0000-0000-00000000000a', 'В работе',    100, current_date, 'once', 'in_progress', now(), null, 0, '[]'),
  ('cx-staff', 'Своя фирма',  'c0000000-0000-0000-0000-00000000000a', 'От бухгалтера', 100, current_date, 'once', 'new',       now(), '0000c001-0000-0000-0000-00000000c001', 0, '[]'),
  ('cx-part',  'Своя фирма',  'c0000000-0000-0000-0000-00000000000a', 'Частично',    100, current_date, 'once', 'new',         now(), null, 40, '[{"amount":40}]'),
  ('cx-other', 'Чужая фирма', 'c0000000-0000-0000-0000-00000000000b', 'Чужой платёж', 100, current_date, 'once', 'new',        now(), null, 0, '[]');

-- ---- 1-2) доступ: путь клиента открыт анониму, служебная функция — нет ----
select ok(has_function_privilege('anon', 'public.cancel_payment_by_token(text,text)', 'EXECUTE'),
          'клиент по ссылке (anon) может отменить заявку');
select ok(not has_function_privilege('anon', 'public.sync_delete_webhook()', 'EXECUTE')
          and not has_function_privilege('authenticated', 'public.sync_delete_webhook()', 'EXECUTE'),
          'sync_delete_webhook не вызвать ни анониму, ни сотруднику');

-- Дальше — как настоящий клиент: роль anon и её JWT (журнал берёт роль оттуда)
set local role anon;
select set_config('request.jwt.claims', '{"role":"anon"}', true);

-- ---- 3) своя «Принятая» отменяется ----
select is(cancel_payment_by_token('tokCancelA', 'cx-new'), 'Поставщик', 'отмена возвращает получателя');

-- ---- 4-9) отказы ----
select throws_ok($$ select cancel_payment_by_token('tokCancelA', 'cx-work') $$,
                 'Заявку уже взяли в работу — отменить её может только бухгалтер. Напишите ему.',
                 'взятую в работу — нельзя, с понятной причиной');
select throws_ok($$ select cancel_payment_by_token('tokCancelA', 'cx-staff') $$,
                 'Заявку уже взяли в работу — отменить её может только бухгалтер. Напишите ему.',
                 'заведённую бухгалтером — нельзя');
select throws_ok($$ select cancel_payment_by_token('tokCancelA', 'cx-part') $$,
                 'Заявку уже взяли в работу — отменить её может только бухгалтер. Напишите ему.',
                 'с оплаченной частью — нельзя');
select throws_ok($$ select cancel_payment_by_token('tokCancelA', 'cx-other') $$,
                 'Заявка не найдена', 'чужую заявку своей ссылкой — нельзя, и не видно, что она есть');
select throws_ok($$ select cancel_payment_by_token('нет-такого', 'cx-other') $$,
                 'Неверный токен клиента', 'с неверной ссылкой — нельзя');
select throws_ok($$ select cancel_payment_by_token('tokCancelA', 'cx-new') $$,
                 'Заявка не найдена', 'повторная отмена — заявки уже нет');

reset role;

-- ---- 10-13) что в базе ----
select is((select count(*)::int from payments where id = 'cx-new'), 0, 'отменённой заявки больше нет');
select is((select array_agg(id order by id) from payments where id like 'cx-%'),
          array['cx-other', 'cx-part', 'cx-staff', 'cx-work'], 'остальные на месте');
select is((select changed_role from payments_audit where payment_id = 'cx-new' and action = 'DELETE'
            order by id desc limit 1), 'anon',
          'журнал: удалил клиент (anon) — по этому notify-payment пишет бухгалтеру');
select is((select changes -> 'deleted' ->> 'payee' from payments_audit
            where payment_id = 'cx-new' and action = 'DELETE' order by id desc limit 1), 'Поставщик',
          'в журнале снимок строки — заявку можно восстановить');

-- ---- 14-17) вебхук на удаление копируется с «notify-payment» ----
select is(sync_delete_webhook(), false, 'исходного вебхука нет — копия не создаётся');
create trigger "notify-payment"
  after insert on public.payments
  for each row execute function supabase_functions.http_request(
    'https://example.test/functions/v1/notify-payment', 'POST',
    '{"Content-type":"application/json","Authorization":"Bearer sek","x-webhook-secret":"wh"}', '{}', '5000');
select is(sync_delete_webhook(), true, 'исходный есть — копия создана');
select ok((select tgtype::int & 8 = 8 and tgtype::int & 4 = 0 from pg_trigger
            where tgrelid = 'public.payments'::regclass and tgname = 'notify-payment-delete'),
          'копия срабатывает на удаление, а не на вставку');
select is((select encode(tgargs, 'escape') from pg_trigger
            where tgrelid = 'public.payments'::regclass and tgname = 'notify-payment-delete'),
          (select encode(tgargs, 'escape') from pg_trigger
            where tgrelid = 'public.payments'::regclass and tgname = 'notify-payment'),
          'адрес и заголовки (с секретами) — ровно те же, что у исходного');

select * from finish();
rollback;
