-- Клиент отменяет свою заявку (30.11).
--
-- Повод — живой случай: клиент оформил заявку, потом пришёл акт сверки с
-- переплатой, платить не нужно. Удалить заявку сам он не мог, а «Исправить»
-- сумму на 0 база не даёт (сумма > 0), и клиент писал владельцу в личку.
--
-- Решение владельца: отменить можно, пока заявка «Принята» — бухгалтер её ещё
-- не взял в работу. Взятую — только через бухгалтера: он мог уже открыть банк.
-- Заявку удаляем, а не заводим статус «отменена»: статус пришлось бы учить
-- очередь, кабинет, бота, утреннее письмо и выгрузку. Журнал хранит снимок
-- удалённой строки (changes.deleted) с changed_role = 'anon' — по нему видно,
-- что отменил клиент, и заявку можно восстановить (RUNBOOK 6.8).

create or replace function public.cancel_payment_by_token(p_token text, p_id text)
returns text language plpgsql security definer set search_path = public as $$
declare v_client clients; v_payee text; v_status text;
begin
  perform check_rate_limit(p_token, 'cancel', 10, interval '1 minute');

  select * into v_client from clients where token = p_token;
  if v_client.id is null then
    raise exception 'Неверный токен клиента';
  end if;

  -- Условие — в самом delete: между показом кнопки и нажатием бухгалтер мог
  -- взять заявку в работу, и тогда удалять её нельзя.
  delete from payments
   where id = p_id and client_id = v_client.id
     and status = 'new' and created_by_staff is null
     and coalesce(paid_amount, 0) = 0
  returning payee into v_payee;

  if v_payee is null then
    select status into v_status from payments where id = p_id and client_id = v_client.id;
    if v_status is null then
      raise exception 'Заявка не найдена';
    end if;
    raise exception 'Заявку уже взяли в работу — отменить её может только бухгалтер. Напишите ему.';
  end if;
  return v_payee;
end; $$;

revoke all on function public.cancel_payment_by_token(text, text) from public;
grant execute on function public.cancel_payment_by_token(text, text) to anon, authenticated;

-- ---------------------------------------------------------------------------
-- Бухгалтер должен узнать об отмене: он мог как раз собираться платить.
-- Сообщение шлёт notify-payment по вебхуку на DELETE.
--
-- Вебхуки живут вне миграций, в scripts/webhooks.sql: в их заголовках ключ и
-- секрет, а репозиторий публичный. Поэтому новый вебхук здесь не пишется
-- руками, а копируется с уже настроенного «notify-payment» — тот же адрес и
-- те же заголовки, только на удаление. Секреты остаются там, где были, — в
-- базе. Нет исходного вебхука (локальный стек) — пропускаем.
--
-- Функцией, а не разовым блоком: её же зовёт scripts/webhooks.sql после
-- перевыпуска секретов, иначе копия осталась бы со старыми.
-- ---------------------------------------------------------------------------
create or replace function public.sync_delete_webhook()
returns boolean language plpgsql security definer set search_path = public as $$
declare v_args text[]; v_sql text;
begin
  select array(
           select convert_from(decode(a, 'escape'), 'UTF8')
             from unnest(string_to_array(encode(t.tgargs, 'escape'), '\000')) with ordinality as x(a, n)
            where n <= t.tgnargs order by n)
    into v_args
    from pg_trigger t
    join pg_proc p      on p.oid = t.tgfoid
    join pg_namespace n on n.oid = p.pronamespace
   where t.tgrelid = 'public.payments'::regclass and not t.tgisinternal
     and t.tgname = 'notify-payment'
     and n.nspname = 'supabase_functions' and p.proname = 'http_request';

  execute 'drop trigger if exists "notify-payment-delete" on public.payments';
  if v_args is null or array_length(v_args, 1) is null then
    raise notice 'вебхука notify-payment нет — notify-payment-delete не создан';
    return false;
  end if;

  select format('create trigger "notify-payment-delete" after delete on public.payments '
                'for each row execute function supabase_functions.http_request(%s)',
                string_agg(quote_literal(a), ', ' order by n))
    into v_sql
    from unnest(v_args) with ordinality as x(a, n);
  execute v_sql;
  return true;
end; $$;

revoke all on function public.sync_delete_webhook() from public, anon, authenticated;

select public.sync_delete_webhook();
