'use strict';

(() => {
  const el = id => document.getElementById(id);
  const lamp = globalThis.TuyaLamp;
  const codec = globalThis.TuyaBeaconCodec;
  const usb = navigator.usb;
  const commands = document.querySelectorAll('[data-command], #brightness');
  const pending = new Map();
  let key = null;
  let job = null;
  let watcher = null;
  let watchFailed = false;
  let switching = false;
  let valid = false;

  function message(text, error = false, node = el('status')) {
    if (node.textContent !== text) node.textContent = text;
    node.classList.toggle('error', error);
  }

  function renderLampStatus() {
    const text = {
      waiting: 'Ждём сигнал лампы.',
      seen: 'Лампа в эфире.',
      silent: 'Нет свежего сигнала лампы.',
    };
    const status = lamp?.connected && key && !watchFailed ? text[lamp.availability] : '';
    message(status, false, el('lamp-status'));
  }

  function render() {
    const connected = lamp?.connected === true;
    const ready = connected && key && !switching && valid;
    const badge = el('connection-status');
    badge.textContent = connected ? 'ASUS подключён' : 'ASUS не подключён';
    badge.dataset.state = connected ? 'ready' : '';
    el('connect-usb').hidden = connected;
    el('connect-usb').disabled = switching || !usb || !valid;
    el('disconnect-usb').hidden = !connected;
    el('disconnect-usb').disabled = switching;
    el('key').disabled = Boolean(key) || !valid;
    el('prepare').disabled = Boolean(key) || !valid;
    el('forget').disabled = !key;
    for (const control of commands) control.disabled = !ready;
    renderLampStatus();
  }

  async function processQueue(current) {
    const {signal} = current.controller;
    try {
      await stopWatching();
      while (pending.size && !signal.aborted) {
        const [setting, intent] = pending.entries().next().value;
        pending.delete(setting);
        message('Отправляем…');
        await lamp.send(key, intent, {
          signal,
          superseded: () => pending.has(setting),
          retrySuperseded: () => pending.size > 0,
          onSent: () => {
            if (!signal.aborted) message('Команда отправлена.');
          },
        });
      }
    } catch (error) {
      if (!signal.aborted) {
        message(error.message, true);
        pending.clear();
      }
    } finally {
      job = null;
      render();
      runQueue();
      startWatching();
    }
  }

  function runQueue() {
    if (job || switching || !lamp?.connected || !key || !pending.size) return;
    const current = {controller: new AbortController()};
    job = current;
    render();
    current.done = processQueue(current);
  }

  function cancelQueue() {
    pending.clear();
    job?.controller.abort();
  }

  function startWatching() {
    if (watcher || watchFailed || job || switching || !lamp?.connected || !key) return;
    const controller = new AbortController();
    const current = {controller, done: null};
    watcher = current;
    const {signal} = controller;
    current.done = lamp.watch(key, signal, source => {
      if (signal.aborted || job) return;
      message(source === 'lamp' ? 'Получен счётчик лампы.' : 'Получен номер команды по Bluetooth.');
    }).catch(error => {
      if (signal.aborted) return;
      watchFailed = true;
      message('Автоприём недоступен. ' + error.message, true);
    }).finally(() => {
      if (watcher === current) watcher = null;
      render();
      startWatching();
    });
  }

  function stopWatching() {
    watcher?.controller.abort();
    return watcher?.done;
  }

  function clearKey() {
    cancelQueue();
    void stopWatching();
    key?.fill(0);
    key = null;
    lamp?.resetPresence();
    el('key').value = '';
    message('', false, el('key-status'));
  }

  function unlock() {
    if (key || !valid) return;
    let candidate;
    try {
      candidate = codec.keyBytes(el('key').value);
      if (!codec.verifyKey(candidate)) throw new Error('Проверьте ключ лампы.');
      key = candidate;
      candidate = null;
      lamp.resetPresence();
      watchFailed = false;
      message('Лампа разблокирована.', false, el('key-status'));
      if (lamp.connected) message('Готово.');
      startWatching();
    } catch (error) {
      message(error.message, true, el('key-status'));
    } finally {
      candidate?.fill(0);
      el('key').value = '';
      render();
    }
  }

  async function changeAdapter(connect) {
    switching = true;
    render();
    try {
      if (connect) {
        await lamp.connect();
        watchFailed = false;
        message(key ? 'Готово.' : 'Введите ключ лампы.');
      } else {
        cancelQueue();
        const stopping = stopWatching();
        await job?.done;
        await stopping;
        await lamp.disconnect();
        message('ASUS отключён.');
      }
    } catch (error) {
      const text = error.name === 'NotFoundError' ? 'Выбор адаптера отменён.' : error.message;
      message(text, true);
    } finally {
      switching = false;
      render();
      runQueue();
      startWatching();
    }
  }

  function queueCommand(kind, percent) {
    const setting = kind === 'on' || kind === 'off' ? 'power' : kind;
    pending.delete(setting);
    pending.set(setting, {kind, percent});
    runQueue();
  }

  el('connect-usb').addEventListener('click', () => changeAdapter(true));
  el('disconnect-usb').addEventListener('click', () => changeAdapter(false));
  el('prepare').addEventListener('click', unlock);
  el('key').addEventListener('keydown', event => { if (event.key === 'Enter') unlock(); });
  el('forget').addEventListener('click', () => {
    clearKey();
    message(lamp.connected ? 'Введите ключ лампы.' : 'Подключите адаптер ASUS.');
    render();
  });
  document.querySelectorAll('[data-command]').forEach(button => {
    button.addEventListener('click', () => queueCommand(button.dataset.command));
  });
  const brightness = el('brightness');
  brightness.addEventListener('input', () => { el('brightness-value').value = brightness.value + '%'; });
  brightness.addEventListener('change', () => queueCommand('brightness', Number(brightness.value)));

  usb?.addEventListener('disconnect', event => {
    if (event.device.vendorId !== 0x0b05 || event.device.productId !== 0x17cb) return;
    cancelQueue();
    void stopWatching();
    void lamp.disconnect();
    message('ASUS отключён. Подключите его снова.');
    render();
  });
  window.addEventListener('pagehide', () => {
    clearKey();
    void lamp?.disconnect();
    render();
  });

  try { valid = Boolean(lamp && codec?.selfTest()); } catch (_) {}
  if (!valid) message('Панель не прошла проверку. Откройте её заново.', true);
  else if (!usb) message('Для управления откройте панель в Chrome или Edge.', true);
  render();
  setInterval(renderLampStatus, 500);
})();
