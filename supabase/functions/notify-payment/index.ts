import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

// Нужен только ради журнала отказов. SB_SECRET_KEY — новый ключ,
// SUPABASE_SERVICE_ROLE_KEY — legacy, который платформа подставляет сама.
const sb = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SB_SECRET_KEY") ?? Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
);

// Читаем через ?? "", а не через `!`: восклицательный знак — это обещание
// компилятору, а не проверка. Пропади секрет — функция падала прямо на импорте
// с невнятным 500 и не успевала даже записать отказ в журнал (M4.4).
const BOT = Deno.env.get("TELEGRAM_BOT_TOKEN") ?? "";

// Адрес Telegram подменяется только в локальной проверке (tools/notifycheck.mjs
// ставит на его место заглушку и читает, что именно ушло бухгалтерам). В проде
// переменной нет.
const TG = Deno.env.get("TELEGRAM_API") ?? "https://api.telegram.org";

// Номеров бухгалтеров здесь больше нет. Раньше «новая заявка» уходила всем из
// секрета TELEGRAM_CHAT_ID, чей бы клиент ни был, — теперь адресатов по каждой
// заявке считает база (notify_staff_chats, см. staffChats ниже).

// Кто имеет право дёргать эту функцию. Verify JWT принимает любой валидный ключ
// проекта, включая публичный из фронта, — то есть без своей проверки кто угодно
// мог бы слать бухгалтерам «новую заявку» с произвольным текстом и ссылкой.
// Пока WEBHOOK_SECRET не задан, проверка выключена: см. notify-client.
const WEBHOOK_SECRET = Deno.env.get("WEBHOOK_SECRET") ?? "";
function fromWebhook(req: Request) {
  if (!WEBHOOK_SECRET) return true;
  return req.headers.get("x-webhook-secret") === WEBHOOK_SECRET;
}

// Неудачная отправка — в журнал, а не только в консоль. У Database Webhooks
// нет ретраев, console.error никто не читает, и уведомление просто исчезает.
// Сам журнал падать не имеет права.
async function logFailure(branch: string, paymentId: unknown, chatId: unknown, detail: string) {
  try {
    await sb.from("notify_failures").insert({
      fn: "notify-payment", branch,
      payment_id: paymentId == null ? null : String(paymentId),
      chat_id: chatId == null ? null : String(chatId),
      detail: detail.slice(0, 2000),
    });
  } catch (e) {
    console.error("не записался notify_failures:", e);
  }
}

// Кому из сотрудников слать: бухгалтер клиента плюс админы. Правило живёт в
// базе (notify_staff_chats) — одно на обе функции уведомлений и на утреннее
// письмо. Та же обёртка есть в notify-client.
//
// shared — на случай, когда у двух бухгалтеров один Telegram на двоих (общий
// телефон): база называет этот чат и имя бухгалтера клиента, и сообщение в
// него уходит с именем в заголовке — иначе в общем чате не понять, чьё оно.
type Staff = { chats: string[]; shared: { chat: string; name: string } | null };
async function staffChats(rec: Record<string, unknown>, branch: string): Promise<Staff> {
  const { data, error } = await sb.rpc("notify_staff_chats", { p_client_id: rec.client_id ?? null });
  if (error) {
    console.error("notify_staff_chats:", error);
    await logFailure(branch, rec.id, null, `не удалось получить адресатов: ${error.message}`);
    return { chats: [], shared: null };
  }
  if (data?.unreachable) {
    await logFailure(branch, rec.id, null,
      `у бухгалтера «${data.unreachable}» не указан telegram_id — уведомление ушло только админу`);
  }
  return {
    chats: Array.isArray(data?.chats) ? data.chats : [],
    shared: data?.shared?.chat && data?.shared?.name
      ? { chat: String(data.shared.chat), name: String(data.shared.name) } : null,
  };
}
// Хвост заголовка для этого чата: « · Елена» в общем чате, пусто в остальных.
function forWhom(s: Staff, chat: string) {
  return s.shared && s.shared.chat === String(chat) ? ` · ${esc(s.shared.name)}` : "";
}

const months = ["янв","фев","мар","апр","мая","июн","июл","авг","сен","окт","ноя","дек"];

// Сообщение уходит с parse_mode: HTML, а поля заявки пишет клиент. Без
// экранирования `<b` в названии получателя ломает разметку, а `<a href=…>`
// подменяет ссылку в уведомлении бухгалтеру (находка M4.3).
// Telegram разбирает подмножество HTML — ему хватает трёх символов.
function esc(s: unknown) {
  return String(s ?? "").replace(/[&<>]/g, (c) => ({"&":"&amp;","<":"&lt;",">":"&gt;"}[c]!));
}

// Ссылка идёт в href, поэтому проверяем схему, а не экранируем: `javascript:`
// экранирование пережил бы. Зеркалит is_safe_file_url в базе — та не пускает
// такие ссылки в новые заявки, эта прикрывает те, что завелись раньше.
function safeUrl(u: unknown) {
  const s = String(u ?? "");
  return /^https?:\/\/[^\s"'<>]+$/i.test(s) ? s : "";
}

function fmtDate(iso: string) {
  const [y, m, d] = iso.split("-");
  return `${parseInt(d)} ${months[parseInt(m) - 1]} ${y}`;
}

function fmtMoney(v: number) {
  return v.toLocaleString("ru-RU", {minimumFractionDigits: 2, maximumFractionDigits: 2}) + " Br";
}

// Разослать сотрудникам одно сообщение: заголовок у каждого чата свой (см.
// forWhom), тело общее. Каждому отдельно, ошибка одного не блокирует остальных.
async function sendStaff(branch: string, rec: Record<string, unknown>, title: string, lines: string) {
  if (!BOT) {
    await logFailure(branch, rec.id, null, "не задан TELEGRAM_BOT_TOKEN");
    return new Response("not configured", { status: 500 });
  }
  const staff = await staffChats(rec, branch);
  if (!staff.chats.length) {
    await logFailure(branch, rec.id, null,
      "некому отправить: ни у бухгалтера клиента, ни у админов не указан telegram_id");
    return new Response("no recipients", { status: 500 });
  }
  await Promise.all(staff.chats.map(async (chat) => {
    // fetch БРОСАЕТ при сетевой ошибке, а не возвращает !ok. Необёрнутый, он
    // проходил мимо журнала и ронял Promise.all целиком — тот же класс, что
    // уже закрыт в notify-client.
    let res: Response;
    try {
      res = await fetch(`${TG}/bot${BOT}/sendMessage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id: chat,
          text: `${title}${forWhom(staff, chat)}</b>\n` + lines,
          parse_mode: "HTML",
          disable_web_page_preview: true,
        }),
      });
    } catch (e) {
      const detail = `Telegram недоступен: ${e instanceof Error ? e.message : String(e)}`;
      console.error(detail);
      await logFailure(branch, rec.id, chat, detail);
      return;
    }
    if (!res.ok) {
      // Без этой записи бухгалтеры просто не узнали бы о заявке, и никто бы
      // этого не заметил (M4.4).
      const detail = await res.text();
      console.error(`Telegram error for ${chat}:`, detail);
      await logFailure(branch, rec.id, chat, `${res.status} ${detail}`);
    }
  }));
  return new Response("ok");
}

// Тело сообщения о заявке — одинаковое у «новой» и «отменённой».
function paymentLines(rec: Record<string, any>, withFile: boolean) {
  const fileUrl = withFile ? safeUrl(rec.file_url) : "";
  return [
    ``,
    `👤 Клиент: ${esc(rec.client || "—")}`,
    `💳 Кому: ${esc(rec.payee || "—")}`,
    // суммы может не быть: с приложенным документом она необязательна (05.10)
    `💰 Сумма: ${rec.amount == null ? "в документе" : fmtMoney(Number(rec.amount))}`,
    `📅 Срок: ${rec.due ? fmtDate(rec.due) : "—"}`,
    rec.purpose    ? `📝 ${esc(rec.purpose)}`    : null,
    rec.requisites ? `🔢 ${esc(rec.requisites)}` : null,
    fileUrl        ? `📎 <a href="${fileUrl}">Открыть файл</a>` : null,
  ].filter(Boolean).join("\n");
}

// Клиент отменил заявку (30.11, cancel_payment_by_token). Вебхук на DELETE
// срабатывает на любое удаление — бухгалтер сам удалил из очереди, «Отменить
// оплату» убрала копию повторяющегося. Сообщаем только об отмене клиентом, а
// узнаём её по журналу: удаление пишется туда со снимком строки и ролью, и
// клиент по ссылке — это роль anon. Своё удаление сотруднику пересказывать
// незачем.
async function cancelled(rec: Record<string, any>) {
  const { data, error } = await sb.from("payments_audit")
    .select("changed_role").eq("payment_id", String(rec.id)).eq("action", "DELETE")
    .order("id", { ascending: false }).limit(1);
  if (error) {
    await logFailure("отмена клиентом", rec.id, null, `не прочитался журнал: ${error.message}`);
    return new Response("audit error", { status: 500 });
  }
  if (data?.[0]?.changed_role !== "anon") return new Response("skip: not by client");
  // Файл не прикладываем: заявки больше нет, а ссылка — тот же счёт, что
  // пришёл в «новой заявке».
  return await sendStaff("отмена клиентом", rec, "❌ <b>Клиент отменил заявку", paymentLines(rec, false));
}

serve(async (req) => {
  if (!fromWebhook(req)) return new Response("forbidden", { status: 403 });
  try {
    const body = await req.json();
    if (body?.type === "DELETE") {
      if (!body.old_record) return new Response("no record", { status: 400 });
      return await cancelled(body.old_record);
    }
    const record = body?.record;
    if (!record) return new Response("no record", { status: 400 });

    // следующая копия повторяющегося платежа создаётся системой после «Оплачено» —
    // клиент такую заявку не подавал, уведомлять о ней не нужно
    if (record.auto_created) return new Response("skip: auto-created");

    // заявку завёл сам сотрудник (для клиента или личную задачу) — бухгалтерам
    // уведомление не нужно, а личная задача вообще приватная.
    // Уведомление клиенту о таких заявках — отдельная задача, пока не делаем.
    if (record.created_by_staff) return new Response("skip: staff-created");

    // Некому слать — это поломка настройки, а не «нечего делать»: заявка есть,
    // а бухгалтеры о ней не узнают; sendStaff пишет это в журнал. Проверка
    // ПОСЛЕ пропусков выше: по авто-копиям адресатов искать незачем.
    return await sendStaff("новая заявка", record, "📋 <b>Новая заявка на оплату", paymentLines(record, true));
  } catch (e) {
    console.error(e);
    await logFailure("вызов целиком", null, null,
      `исключение: ${e instanceof Error ? e.message : String(e)}`);
    return new Response("error", { status: 500 });
  }
});
