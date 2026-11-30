import { useRemote, sb, load, uploadFiles, updateContentRemote, insertPaymentRemote } from './supabase.js';
import { state } from './state.js';
import { todayStr, fmtDate, workingDueFor, fmtDateDow } from './dates.js';
import { esc, toast, genId, docPayee, isDocPayee } from './utils.js';
import { onLoggedIn, doLogin, doLogout } from './auth.js';
import { PERSONAL, addClient, refreshClients, rotateClientToken, deleteClientById, renderClients, saveClientEdit, exportPreview, setClientFilter, staffNameById } from './clients.js';
import { exportClientPayments } from './export.js';
import { render, onListClick, initQueue } from './queue.js';
import {
  loadClientByToken, loadPaymentsByToken, submitPaymentByToken, editPaymentByToken, cancelPaymentByToken, renderClient,
  resetClientFilter, openClientReply, initClientReply,
} from './client_view.js';
import { initThreadDialog } from './thread.js';
import { initInviteDialog, openInvite } from './invite.js';
import { ico } from './icons.js';

// ---------- навигация ----------

function switchView(v) {
  document.getElementById("view-queue").classList.toggle("hidden", v !== "queue");
  document.getElementById("view-form").classList.toggle("hidden",  v !== "form");
  document.getElementById("view-login").classList.toggle("hidden", v !== "login");
  document.getElementById("view-clients").classList.toggle("hidden", v !== "clients");
  // главное число и вкладки очереди — полосы вне <main>, прячем вместе с ней
  document.getElementById("qTop").classList.toggle("hidden", v !== "queue" || !!state.TOKEN);
  document.getElementById("tabQueue").classList.toggle("active", v === "queue");
  document.getElementById("tabForm").classList.toggle("active",  v === "form");
  const tc = document.getElementById("tabClients");
  if (tc) tc.classList.toggle("active", v === "clients");
  if (v === "queue") { state.TOKEN ? renderClient() : render(); }
  // счётчик заявок в карточках считается по загруженной очереди — при входе
  // на экран она уже загружена, поэтому перерисовываем здесь, а не при логине
  if (v === "clients" && !state.TOKEN && state.currentStaff) renderClients();
}

// ---------- поллинг ----------

function startPoll() {
  if (state._pollStarted || !useRemote) return;
  state._pollStarted = true;
  setInterval(() => {
    if (document.getElementById("view-queue").classList.contains("hidden")) return;
    if (state.TOKEN) {
      loadPaymentsByToken(state.TOKEN).then(renderClient);
    } else {
      load().then(render);
    }
  }, 15000);
}

// ---------- режим редактирования заявки (клиент) ----------

// Режим формы: "new" — новая заявка, "edit" — правка, "dup" — повтор прошлого
// платежа (это тоже новая заявка, но с подставленными данными). Помним его,
// чтобы после неудачной отправки вернуть те же подписи.
let formMode = "new";

function setFormMode(mode) {
  formMode = mode;
  const title  = document.getElementById("formTitle");
  const sub    = document.getElementById("formSub");
  const btn    = document.querySelector("#payForm .submit");
  const cancel = document.getElementById("formCancel");
  // из правки и повтора есть куда вернуться, ничего не отправляя
  if (cancel) cancel.classList.toggle("hidden", mode === "new");
  if (mode === "edit") {
    if (title) title.textContent = state.TOKEN ? "Исправить заявку" : "Редактирование заявки";
    if (sub)   sub.textContent   = state.TOKEN
      ? "Бухгалтер ещё не взял её в работу — можно поправить что угодно."
      : "Измените нужные поля и сохраните. Если заявку оставлял клиент — он получит уведомление о правке.";
    if (btn)   btn.textContent   = "Сохранить изменения";
    return;
  }
  if (mode === "dup" && state.TOKEN) {
    if (title) title.textContent = "Повторить платёж";
    if (sub)   sub.textContent   = "Данные подставлены из прошлого платежа — проверьте дату и сумму. Файлы не переносятся: к новому платежу нужен свой счёт.";
  } else {
    if (title) title.textContent = "Поручение на оплату";
    if (sub)   sub.textContent   = "Заполните поля — бухгалтер сразу увидит заявку в очереди со сроком. Или просто приложите счёт: получателя, сумму и дату тогда можно не заполнять.";
  }
  if (btn) btn.textContent = "Отправить поручение";
}

// ---------- прикреплённые файлы ----------
// state.formFiles — то, что уже загружено (при правке и дубликате). Выбранное
// в поле «файл» добавится к этому списку при отправке.
// С приложенным документом получатель, сумма и дата необязательны: всё это
// написано в счёте, и клиент не должен перепечатывать его руками (решение
// 05.10). Без файла — обязательны, как раньше. Настоящая проверка — в базе
// (validate_payment_fields); здесь форма только перестаёт требовать лишнее.
function syncRequired(hasFiles) {
  const f = document.getElementById("payForm");
  if (!f) return;
  ["payee", "amount", "due"].forEach(n => { f[n].required = !hasFiles; });
  f.classList.toggle("doc-mode", hasFiles);
  const note = document.getElementById("docNote");
  if (note) note.textContent = hasFiles
    ? "Документ приложен — получателя, сумму и дату можно не заполнять: бухгалтер возьмёт их из документа."
    : "Приложите счёт — тогда получателя, сумму и дату можно не заполнять.";
}

function renderFormFiles() {
  const box = document.getElementById("fileList");
  if (!box) return;
  const kept = state.formFiles || [];
  const input = document.getElementById("fileInput");
  const picked = input ? Array.from(input.files || []) : [];
  syncRequired(kept.length + picked.length > 0);

  if (!kept.length && !picked.length) { box.innerHTML = ""; return; }

  box.innerHTML =
    kept.map((f, i) =>
      `<span class="file-chip">${ico("paperclip", 13, "bare")}${esc(f.name || "файл")}` +
      `<button type="button" class="x" data-rmfile="${i}" title="Убрать файл" aria-label="Убрать файл">${ico("x", 13, "bare")}</button></span>`
    ).join("") +
    picked.map(f => `<span class="file-chip new">${ico("upload", 13, "bare")}${esc(f.name)}</span>`).join("");
}

function fillFormFields(it) {
  const f = document.getElementById("payForm");
  f.payee.value       = it.payee || "";
  f.amount.value      = it.amount != null ? it.amount : "";
  f.requisites.value  = it.requisites || "";
  f.recurrence.value  = it.recurrence || "once";
  f.purpose.value     = it.purpose || "";
  f.needReceipt.checked = !!it.needReceipt;
  const fi = document.getElementById("fileInput");
  if (fi) fi.value = "";
  state.formFiles = (it.files || []).slice();
  renderFormFiles();
}

function fillFormForEdit(it) {
  fillFormFields(it);
  document.getElementById("payForm").due.value = it.due || todayStr();
  state.editingId = it.id;
  state.editingDue = it.due || null;
  // набор файлов в базе на момент открытия — условие записи правки (M7.1);
  // у только что заведённой в этой вкладке заявки filesRaw ещё нет
  state.editingFiles = (it.filesRaw || it.files || []).slice();
  // клиента заявки форма не меняет (его меняет только админ, M9) — показываем,
  // чей платёж, но выбрать другого не даём
  const sel = document.getElementById("ncFormClient");
  if (sel && !state.TOKEN) { sel.value = it.client_id || PERSONAL; sel.disabled = true; }
  setFormMode("edit");
  updateDueHint();
  switchView("form");
}

// M2.4. Клиент выбрал «сегодня», а рабочий день бухгалтерии закончился — сервер
// перенесёт платёж на следующий рабочий день. Говорим об этом под полем даты
// до отправки. Дату, которую при правке не трогали, сервер не переносит, —
// значит и подсказывать нечего. Сотрудника это не касается: его запись идёт
// мимо adjust_due_date.
function updateDueHint() {
  const hint = document.getElementById("dueHint");
  if (!hint) return;
  const due = document.getElementById("payForm").due.value;
  const untouched = state.editingId && due === state.editingDue;
  const moved = state.TOKEN && due && !untouched ? workingDueFor(due) : due;
  if (moved === due) { hint.classList.add("hidden"); hint.textContent = ""; return; }
  hint.textContent = "Рабочий день бухгалтерии закончился (пн–пт до 17:00) — платёж встанет на " +
    fmtDateDow(moved) + ".";
  hint.classList.remove("hidden");
}

// Дубликат: те же данные, но это НОВАЯ заявка. Дату ставим на сегодня — у
// повторного платежа она почти всегда другая, а старая только путала бы.
function fillFormForDuplicate(it) {
  fillFormFields(it);
  // «По документу: счёт.pdf» — имя прошлого файла, а файлы в повтор не идут
  if (isDocPayee(it.payee)) document.getElementById("payForm").payee.value = "";
  document.getElementById("payForm").due.value = todayStr();
  state.editingId = null;
  state.editingDue = null;
  updateDueHint();
  // Файлы намеренно не переносим: у нового платежа свой счёт. Приложить забытый
  // файл легко, а оплатить по позапрошлому счёту — уже не исправить.
  state.formFiles = [];
  renderFormFiles();
  // сотруднику подставляем того же клиента, иначе дубликат уедет в личные задачи
  const sel = document.getElementById("ncFormClient");
  if (sel && !state.TOKEN) { sel.disabled = false; sel.value = it.client_id || PERSONAL; }
  setFormMode("dup");
  switchView("form");
  // клиенту то же самое сказано подзаголовком формы
  if (!state.TOKEN) toast((it.files || []).length
    ? "Данные скопированы. Проверьте дату и сумму, файл приложите заново"
    : "Данные скопированы — проверьте дату и сумму");
}

function resetFormNew() {
  const f = document.getElementById("payForm");
  f.reset();
  // после правки выбор клиента был заблокирован — новая заявка снова выбирает
  const who = document.getElementById("ncFormClient");
  if (who) who.disabled = false;
  state.editingId = null;
  state.editingDue = null;
  state.formFiles = [];
  renderFormFiles();
  const dueEl = document.querySelector('input[name=due]');
  if (dueEl) dueEl.value = todayStr();
  if (state.TOKEN && state.clientInfo) f.client.value = state.clientInfo.name;
  setFormMode("new");
  updateDueHint();
}

// ---------- отправка формы ----------

// M7.1. Пока бухгалтер правил заявку, её файлы поменялись — чаще всего клиент
// приложил счёт ответом на вопрос. Правка не записана. Форму не закрываем и
// набранное не трогаем, а сводим файлы: что добавили в базе — в форму, что там
// убрали — из формы, только что загруженное сейчас — оставляем. Человек видит
// итог и сохраняет ещё раз.
function filesChangedMeanwhile(it, fresh, uploaded, fileInput) {
  if (!fresh) {
    state.items = state.items.filter(x => x !== it);
    toast("Заявку удалили, пока вы её правили — сохранять некуда");
    return;
  }
  const seenUrls   = new Set((state.editingFiles || []).map(x => x.url));
  const serverUrls = new Set(fresh.filesRaw.map(x => x.url));
  const added = fresh.filesRaw.filter(x => !seenUrls.has(x.url));
  state.formFiles = (state.formFiles || []).filter(x => serverUrls.has(x.url))
    .concat(uploaded, added);
  state.editingFiles = fresh.filesRaw.slice();
  // загруженное уже лежит в formFiles — второй раз из поля его не грузим
  if (fileInput) fileInput.value = "";
  renderFormFiles();
  Object.assign(it, fresh);   // очередь за формой — уже по базе
  toast(added.length
    ? `Пока вы правили, в заявку добавили: ${added.map(x => x.name || "файл").join(", ")}. Файл теперь в форме — проверьте и сохраните ещё раз`
    : "Файлы заявки тем временем изменили — форма обновлена, проверьте и сохраните ещё раз");
}

// Работаем пн–пт: будущий платёж на сб/вс не проводится. Сегодняшний выходной
// сервер сам перенесёт на ближайший рабочий день, поэтому его не блокируем.
function weekendDueBlocked(dueStr) {
  if (!dueStr || dueStr <= todayStr()) return false;
  const g = new Date(dueStr + "T00:00:00Z").getUTCDay();
  return g === 0 || g === 6;
}

async function onSubmit(e) {
  e.preventDefault();
  const f = e.target;
  // до загрузки файлов: иначе они улетели бы в хранилище впустую
  const who = document.getElementById("ncFormClient");
  if (!state.TOKEN && !state.editingId && who && !who.value) {
    toast("Выберите, для кого платёж: клиента или «Личная задача»");
    who.focus();
    return;
  }
  if (state.TOKEN && weekendDueBlocked(f.due.value)) {
    toast("В выходной платёж не проводится — выберите рабочий день (пн–пт)");
    return;
  }
  const fileInput = document.getElementById("fileInput");
  const submitBtn = f.querySelector(".submit");
  const wasEditing = !!state.editingId;
  const editedId = state.editingId;
  let newId = null;
  submitBtn.disabled = true; submitBtn.textContent = wasEditing ? "Сохраняем…" : "Отправляем…";

  // прежние вложения плюс только что выбранные
  const uploaded = await uploadFiles(fileInput.files);
  const files = (state.formFiles || []).concat(uploaded);
  if (files.length > 10) {
    toast("Больше 10 файлов не приложить — уберите лишние");
    submitBtn.disabled = false; setFormMode(formMode);
    return;
  }

  // Без документа получатель, сумма и дата обязательны. Форма это проверяет
  // сама, но только пока файл выбран: если он не загрузился (не тот тип,
  // больше 10 МБ), заявка осталась бы и без документа, и без данных.
  let payee = f.payee.value.trim();
  const amount = parseFloat(f.amount.value) || null;
  let due = f.due.value || null;
  if (!files.length && (!payee || amount == null || !due)) {
    toast((fileInput.files.length ? "Файл не приложился. " : "") +
      "Без документа нужны получатель, сумма и дата — заполните их или приложите другой файл");
    fileInput.value = "";
    renderFormFiles();
    submitBtn.disabled = false; setFormMode(formMode);
    return;
  }
  if (!payee) payee = docPayee(files);
  // клиенту дату ставит сервер (ближайший рабочий день); запись сотрудника
  // идёт мимо RPC, поэтому считаем здесь тем же правилом
  if (!due && !state.TOKEN) due = workingDueFor(todayStr());

  try {
    if (state.TOKEN && state.editingId) {
      // Фича 2: редактирование своей заявки (пока status='new')
      await editPaymentByToken(
        state.TOKEN, state.editingId,
        payee,
        amount,
        f.requisites.value.trim(),
        due,
        f.recurrence.value,
        f.purpose.value.trim(),
        f.needReceipt.checked,
        files,
      );
    } else if (state.TOKEN) {
      // Шаг 7: через RPC submit_payment — заявка сама привязывается к клиенту и бухгалтеру
      newId = await submitPaymentByToken(
        state.TOKEN,
        payee,
        amount,
        f.requisites.value.trim(),
        due,
        f.recurrence.value,
        f.purpose.value.trim(),
        f.needReceipt.checked,
        files,
      );
    } else if (state.editingId) {
      // сотрудник правит существующую заявку
      const it = state.items.find(x => String(x.id) === String(state.editingId));
      if (!it) throw new Error("Заявка не найдена");
      // Правим копию: не прошла запись — в очереди должна остаться заявка из
      // базы, а не то, что набрано в форме.
      const draft = {
        ...it,
        payee,
        amount,
        requisites:  f.requisites.value.trim(),
        due,
        recurrence:  f.recurrence.value,
        purpose:     f.purpose.value.trim(),
        needReceipt: f.needReceipt.checked,
        files,
      };
      // Статус форма не показывает и не меняет, поэтому и не пишем его: раньше
      // сюда уезжал статус из момента открытия формы и откатывал чужое
      // «Отметить оплаченным» (M1.2).
      const r = await updateContentRemote(draft, state.editingFiles);
      if (!r.ok) {
        filesChangedMeanwhile(it, r.current, uploaded, fileInput);
        submitBtn.disabled = false; setFormMode(formMode);
        return;
      }
      Object.assign(it, draft);
    } else {
      // сотрудник заводит заявку: для своего клиента или личную напоминалку
      const sel = document.getElementById("ncFormClient");
      const pickedId = sel && sel.value && sel.value !== PERSONAL ? sel.value : null;
      const picked = pickedId ? state.clientsList.find(c => c.id === pickedId) : null;
      const rec = {
        id: genId(),
        client: picked ? picked.name
                       : (state.currentStaff ? "Личное · " + state.currentStaff.name
                                             : f.client.value.trim()),
        client_id: picked ? picked.id : null,
        createdByStaff: state.currentStaffId || null,
        payee,
        amount, requisites: f.requisites.value.trim(),
        due, recurrence: f.recurrence.value, purpose: f.purpose.value.trim(),
        status: "new", needReceipt: f.needReceipt.checked, files, created: todayStr(),
      };
      // insert одной строки вместо upsert всей очереди: заводя новую заявку,
      // бухгалтер не должен перезаписывать остальные (M1.1)
      await insertPaymentRemote(rec);
      state.items.push(rec);
    }
  } catch(err) {
    console.error(err);
    toast("Ошибка: " + (err.message || err));
    submitBtn.disabled = false; setFormMode(formMode);
    return;
  }

  submitBtn.disabled = false;

  const sentPayee = payee;
  const sentDue   = due;

  if (state.TOKEN) {
    resetFormNew(); // сбрасывает editingId, форму, метку кнопки, имя клиента
    await loadPaymentsByToken(state.TOKEN);
    // Дату называем ту, что записал сервер: «сегодня» после 17:00 он переносит
    // (M2.4), и сообщение с выбранной датой соврало бы.
    const saved = state.items.find(x => String(x.id) === String(wasEditing ? editedId : newId));
    const realDue = saved && saved.due ? saved.due : sentDue;
    const moved = sentDue && realDue !== sentDue ? " Рабочий день бухгалтерии уже закончился, поэтому дата перенесена." : "";
    // Сообщение — над списком: человек уже там, форма скрыта.
    const ok = document.getElementById("clOk");
    ok.innerHTML = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>' +
      "<span><b>" + (wasEditing ? "Заявка исправлена" : "Поручение отправлено") + "</b>" +
      esc((wasEditing
        ? "Платёж «" + sentPayee + "» на " + fmtDate(realDue) + " — бухгалтер видит изменения."
        : "Платёж «" + sentPayee + "» на " + fmtDate(realDue) + " уже в очереди у бухгалтера.") + moved) + "</span>";
    ok.classList.remove("hidden");
    clearTimeout(state._clOkTimer);
    state._clOkTimer = setTimeout(() => ok.classList.add("hidden"), 9000);
    switchView("queue");
    // Ниже обещаем «статус виден ниже» — под активным поиском или фильтром
    // «Оплаченные» свежая заявка в список бы не попала, и обещание бы соврало.
    resetClientFilter();
    renderClient();
    toast(wasEditing ? "Заявка обновлена" : "Заявка отправлена — статус виден ниже");
  } else {
    resetFormNew();
    refreshClients();
    // и после правки, и после новой заявки возвращаем в очередь: иначе сотрудник
    // остаётся на форме и не видит результата — особенно заметно на дубликате.
    // Итог — всплывашкой: зелёная плашка стояла на форме, которая к этому
    // моменту уже скрыта, и её не видел никто.
    switchView("queue");
    render();
    toast(`«${sentPayee}» на ${fmtDate(sentDue)} — ` + (wasEditing ? "заявка обновлена" : "заявка добавлена в очередь"));
  }
}

// ---------- init ----------

async function init() {
  const params = new URLSearchParams(location.search);
  state.TOKEN = params.get("t") || null;

  const dueEl = document.querySelector('input[name=due]');
  if (dueEl) {
    dueEl.value = todayStr();
    dueEl.addEventListener("input", updateDueHint);
    dueEl.addEventListener("change", updateDueHint);
    updateDueHint();   // вечером форма открывается уже с «сегодня»
  }

  // ----- слушатели -----
  // Окна переписки статичны, а заявка внутри меняется — вешаем по одному разу.
  initThreadDialog();
  initInviteDialog();
  initClientReply();
  initQueue();

  document.getElementById("tabQueue").addEventListener("click", () => {
    switchView("queue");
    if (!state.TOKEN && useRemote) load().then(render);
  });
  document.getElementById("tabForm").addEventListener("click", () => {
    if (state.TOKEN) resetFormNew(); // «Новая заявка» всегда чистая, без остатка редактирования
    switchView("form");
  });
  document.getElementById("tabClients").addEventListener("click", () => switchView("clients"));

  const crf = document.getElementById("clientRefresh");
  if (crf) crf.addEventListener("click", () => {
    if (state.TOKEN) {
      loadPaymentsByToken(state.TOKEN).then(() => { renderClient(); toast("Обновлено"); });
    } else if (useRemote) {
      load().then(() => { render(); toast("Обновлено"); });
    } else {
      render();
    }
  });

  // Один обработчик на список и на меню «…» очереди: меню лежит вне #list
  // (поллинг), а «Редактировать» и «Дублировать» в нём те же, что в раскрытой
  // строке.
  const onListArea = e => {
    // сброс поиска/фильтра из пустого состояния клиентского кабинета
    if (state.TOKEN && e.target.closest && e.target.closest("#clReset")) {
      resetClientFilter();
      renderClient();
      return;
    }
    // «Новая заявка» из пустого кабинета — то же, что вкладка
    if (state.TOKEN && e.target.closest && e.target.closest("#clNew")) {
      document.getElementById("tabForm").click();
      return;
    }

    const find = attr => {
      const b = e.target.closest && e.target.closest(`button[${attr}]`);
      if (!b) return null;
      return state.items.find(x => String(x.id) === b.getAttribute(attr)) || null;
    };

    // клиент отвечает на вопрос бухгалтера — окно вне #list, чтобы поллинг
    // не стирал набранный текст
    const rep = find("data-clreply");
    if (rep) { openClientReply(rep); return; }

    const dup = find("data-dup");
    if (dup) { fillFormForDuplicate(dup); return; }

    // клиент отменяет свою заявку; бухгалтеру о ней напишет notify-payment
    const cancel = state.TOKEN ? find("data-cancel") : null;
    if (cancel) {
      if (!confirm(`Отменить заявку «${cancel.payee}»?\n\nБухгалтер получит уведомление, платёж проводиться не будет.`)) return;
      cancelPaymentByToken(state.TOKEN, cancel.id)
        .then(() => toast("Заявка отменена"))
        // взяли в работу, пока кнопка висела — база скажет, что делать дальше
        .catch(err => { console.error(err); toast(err.message || "Не удалось отменить — попробуйте ещё раз"); })
        .finally(() => loadPaymentsByToken(state.TOKEN).then(renderClient));
      return;
    }

    const edit = find("data-edit");
    if (edit) {
      // оплаченный платёж — уже факт, поэтому спрашиваем отдельно
      if (!state.TOKEN && (edit.status === "paid" || edit.status === "sent") &&
          !confirm("Платёж уже проведён. Точно менять данные?\n\nПравка попадёт в журнал изменений.")) return;
      fillFormForEdit(edit);
      return;
    }

    if (!state.TOKEN) onListClick(e); // сотрудник управляет статусами
  };
  document.getElementById("list").addEventListener("click", onListArea);
  document.getElementById("qMenu").addEventListener("click", onListArea);

  // выбранные файлы показываем сразу, чтобы человек видел, что приложилось
  const fileInput = document.getElementById("fileInput");
  if (fileInput) fileInput.addEventListener("change", renderFormFiles);

  document.getElementById("fileList").addEventListener("click", e => {
    const x = e.target.closest && e.target.closest("button[data-rmfile]");
    if (!x) return;
    state.formFiles.splice(Number(x.getAttribute("data-rmfile")), 1);
    renderFormFiles();
  });

  document.getElementById("payForm").addEventListener("submit", onSubmit);

  // «Отменить и вернуться к списку» (правка и повтор): форма очищается, чтобы
  // вкладка «Новая заявка» у сотрудника не открылась с остатком правки
  document.getElementById("formCancel").addEventListener("click", () => {
    resetFormNew();
    document.getElementById("tabQueue").click();
  });

  // Поиск и фильтр в кабинете клиента. Отдельные элементы и отдельные
  // слушатели: тулбар бухгалтера ниже перерисовывает очередь через render(),
  // и клиент увидел бы чужие строки с кнопками «Взять в работу».
  const clSearch = document.getElementById("clSearch");
  if (clSearch) clSearch.addEventListener("input", e => {
    state.clQuery = e.target.value;
    renderClient();
  });
  const clChips = document.getElementById("clChips");
  if (clChips) clChips.addEventListener("click", e => {
    const btn = e.target.closest && e.target.closest("button[data-clf]");
    if (!btn) return;
    state.clFilter = btn.getAttribute("data-clf");
    renderClient();
  });
  // Порядок запоминаем в браузере клиента: выбрал «сначала старые» — так и
  // открывается в следующий раз. Хранилище может быть недоступно (приватный
  // режим) — тогда просто работает порядок по умолчанию.
  try { if (localStorage.getItem("clSort") === "asc") state.clSort = "asc"; } catch (e) {}
  const clSort = document.getElementById("clSort");
  if (clSort) clSort.addEventListener("click", () => {
    state.clSort = state.clSort === "asc" ? "desc" : "asc";
    try { localStorage.setItem("clSort", state.clSort); } catch (e) {}
    renderClient();
  });

  document.getElementById("search").addEventListener("input", render);
  document.getElementById("fClient").addEventListener("change", render);
  document.getElementById("fStatus").addEventListener("change", render);

  // «Сбросить» возвращает очередь к стартовому виду — «Нужно сегодня»
  document.getElementById("clearFilter").addEventListener("click", () => {
    state.quickFilter = "due";
    state.openId = null;
    document.getElementById("search").value = "";
    document.getElementById("fClient").value = "";
    document.getElementById("fStatus").value = "active";
    render();
  });

  document.getElementById("loginBtn").addEventListener("click", async () => {
    const ok = await doLogin();
    if (ok) {
      const loggedIn = await onLoggedIn();
      if (loggedIn) {
        await load(); refreshClients(); render();
        switchView("queue");
        startPoll();
      } else {
        switchView("login");
      }
    }
  });

  document.getElementById("loginPass").addEventListener("keydown", e => {
    if (e.key === "Enter") document.getElementById("loginBtn").click();
  });

  document.getElementById("logoutBtn").addEventListener("click", async () => {
    await doLogout();
    switchView("login");
  });

  document.getElementById("ncAdd").addEventListener("click", addClient);
  document.getElementById("kSearch").addEventListener("input", renderClients);
  document.getElementById("kStaff").addEventListener("change", renderClients);

  // сменили даты выгрузки — пересчитать «N заявок · сумма»
  document.getElementById("clientsList").addEventListener("input", e => {
    const d = e.target.closest && e.target.closest("input[data-from], input[data-to]");
    if (d) exportPreview(d.getAttribute("data-from") || d.getAttribute("data-to"));
  });

  document.getElementById("clientsList").addEventListener("click", e => {
    // «Пригласить» — окно с готовым сообщением и ссылками этого клиента
    const invBtn = e.target.closest && e.target.closest("button[data-invite]");
    if (invBtn) {
      const c = state.clientsList.find(x => x.id === invBtn.getAttribute("data-invite"));
      if (c) openInvite(c, staffNameById, renderClients);
      return;
    }
    const fBtn = e.target.closest && e.target.closest("button[data-kfilter]");
    if (fBtn) {
      setClientFilter(fBtn.getAttribute("data-kfilter"));
      renderClients();
      return;
    }

    const copyBtn = e.target.closest && e.target.closest("button[data-copy]");
    if (copyBtn) {
      const link = copyBtn.getAttribute("data-copy");
      // Ссылка в таблице сокращена, поэтому если буфер недоступен (нет API или
      // браузер отказал — окно не в фокусе, запрещено правами), даём её целиком
      // скопировать руками. Раньше отказ writeText тонул молча.
      const byHand = () => prompt("Скопируйте ссылку клиента:", link);
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(link).then(() => toast("Ссылка скопирована"), byHand);
      } else {
        byHand();
      }
      return;
    }
    const rotBtn = e.target.closest && e.target.closest("button[data-rotate]");
    if (rotBtn) {
      if (!confirm("Перевыпустить ссылку?\n\nСтарая сразу перестанет работать. У клиента отвалится и Telegram-бот: уведомления об оплате перестанут приходить, пока он не откроет НОВУЮ ссылку на бота и не нажмёт «Старт».\n\nНе забудьте отправить ему обе новые ссылки.")) return;
      rotateClientToken(rotBtn.getAttribute("data-rotate"));
      return;
    }

    // «Изменить» (админ) — раскрывает название и бухгалтера под карточкой
    const edBtn = e.target.closest && e.target.closest("button[data-cledit]");
    if (edBtn) {
      const box = document.getElementById("ed-" + edBtn.getAttribute("data-cledit"));
      if (box) box.hidden = !box.hidden;
      return;
    }
    const edSave = e.target.closest && e.target.closest("button[data-edsave]");
    if (edSave) {
      saveClientEdit(edSave.getAttribute("data-edsave"));
      return;
    }

    // «Excel» — раскрывает выбор периода под строкой клиента
    const expBtn = e.target.closest && e.target.closest("button[data-export]");
    if (expBtn) {
      const cid = expBtn.getAttribute("data-export");
      const box = document.getElementById("per-" + cid);
      if (box) box.hidden = !box.hidden;
      if (box && !box.hidden) exportPreview(cid);
      return;
    }

    const goBtn = e.target.closest && e.target.closest("button[data-expgo]");
    if (goBtn) {
      const id = goBtn.getAttribute("data-expgo");
      const from = document.querySelector(`input[data-from="${id}"]`);
      const to   = document.querySelector(`input[data-to="${id}"]`);
      exportClientPayments(id, from ? from.value : "", to ? to.value : "");
      return;
    }

    const delBtn = e.target.closest && e.target.closest("button[data-del]");
    if (delBtn) {
      const id = delBtn.getAttribute("data-del");
      const cl = state.clientsList.find(c => c.id === id);
      if (!confirm(`Удалить клиента «${cl ? cl.name : ""}»? Его ссылка перестанет работать.\n\nЕсли у клиента есть заявки, удаления не произойдёт.`)) return;
      deleteClientById(id);
    }
  });

  // ----- режим клиента по токену (?t=…) -----
  if (state.TOKEN) {
    document.body.classList.add("client-mode");
    document.getElementById("tabQueue").textContent = "Мои платежи";
    document.getElementById("tabForm").textContent  = "Новая заявка";
    document.getElementById("tabs").classList.remove("hidden");

    if (!useRemote) {
      document.getElementById("list").innerHTML =
        '<div class="empty">Режим по токену требует подключения к базе данных.</div>';
      switchView("queue");
      return;
    }

    const clientName = await loadClientByToken(state.TOKEN);
    if (!clientName) {
      document.getElementById("list").innerHTML =
        '<div class="empty">Ссылка недействительна. Обратитесь к бухгалтеру.</div>';
      switchView("queue");
      return;
    }

    state.clientInfo = {name: clientName};

    const ci = document.querySelector('input[name=client]');
    if (ci) { ci.value = clientName; ci.readOnly = true; }

    const firm = document.getElementById("firmName");
    if (firm) { firm.textContent = clientName; firm.classList.remove("hidden"); }

    await loadPaymentsByToken(state.TOKEN);
    switchView(state.items.length ? "queue" : "form");
    startPoll();
    return;
  }

  // ----- режим сотрудника: требуется вход -----
  document.getElementById("tabs").classList.add("hidden");
  if (useRemote) {
    const sess = await sb.auth.getSession();
    if (sess.data && sess.data.session) {
      const loggedIn = await onLoggedIn();
      if (loggedIn) {
        await load(); refreshClients(); render();
        switchView("queue");
        startPoll();
      } else {
        switchView("login");
      }
    } else {
      switchView("login");
    }
  } else {
    await load(); refreshClients(); render();
    switchView("queue");
  }
}

if (document.readyState !== "loading") init();
else document.addEventListener("DOMContentLoaded", init);
