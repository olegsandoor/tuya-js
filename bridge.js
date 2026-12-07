'use strict';

globalThis.TuyaLamp = (() => {
  const name = '3CNOxDuB';
  const maxCounter = 0xffffff;
  const durationMs = 150;
  const firstReceiveMs = 200;
  const coldPingNumber = 3;
  const lampSilenceMs = 6000;
  const radio = new TuyaWebUsb();
  let database;
  let observed = null;
  let firstCommand = true;
  let lastLampReportAt = null;

  class CounterUnavailable extends Error {}

  function availability() {
    if (lastLampReportAt === null) return 'waiting';
    return performance.now() - lastLampReportAt >= lampSilenceMs ? 'silent' : 'seen';
  }

  function resetPresence() {
    lastLampReportAt = null;
    firstCommand = true;
  }

  // Both panels use the same persistent command sequence in the Chrome profile.
  function openDatabase() {
    if (!database) {
      database = new Promise((resolve, reject) => {
        const request = indexedDB.open('tuya-lamp-webusb-v1', 1);
        request.onupgradeneeded = () => request.result.createObjectStore('state');
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(new Error('Не удалось открыть хранилище счётчика.'));
        request.onblocked = () => reject(new Error('Закройте другую вкладку панели.'));
      }).catch(error => {
        database = null;
        throw error;
      });
    }
    return database;
  }

  async function updateCounter(change) {
    const db = await openDatabase();
    return new Promise((resolve, reject) => {
      const transaction = db.transaction('state', 'readwrite', {durability: 'strict'});
      const store = transaction.objectStore('state');
      const request = store.get('lamp-counter');
      let error;
      let next;
      transaction.oncomplete = () => resolve(next);
      transaction.onabort = () => reject(error || new Error('Не удалось сохранить счётчик.'));
      request.onsuccess = () => {
        try {
          const current = request.result;
          next = change(current);
          if (next !== current) store.put(next, 'lamp-counter');
        } catch (failure) {
          error = failure;
          transaction.abort();
        }
      };
    });
  }

  function storedCounter(state) {
    if (!state?.counterInitialized) return null;
    const number = state.lastCounter;
    if (!Number.isInteger(number) || number < 0 || number > maxCounter) {
      throw new Error('Сохранённый счётчик повреждён.');
    }
    return number;
  }

  async function reserve(signal, superseded) {
    let reservation;
    await updateCounter(state => {
      if (signal.aborted || superseded?.()) return state;
      const saved = storedCounter(state);
      if (saved === null && !observed) {
        throw new CounterUnavailable('Счётчика пока нет. Отправьте одну команду с телефона, пока ASUS слушает эфир.');
      }
      const last = Math.max(saved ?? 0, observed?.number ?? 0);
      if (last === maxCounter) throw new Error('Достигнут предел счётчика.');
      reservation = {number: last + 1, id: crypto.randomUUID().replaceAll('-', ''), before: state};
      return {...state, lastCounter: reservation.number, lastRequestId: reservation.id, counterInitialized: true};
    });
    return reservation;
  }

  function release(reservation) {
    return updateCounter(state => {
      if (state?.lastRequestId !== reservation.id) return state;
      return reservation.before ?? {...state, counterInitialized: false, lastRequestId: ''};
    });
  }

  function transmissionSucceeded(report, signal) {
    if (signal.aborted) return false;
    if (report.error || !report.controller_reported_started || !report.controller_confirmed_stop) {
      throw new Error(report.error || 'ASUS не подтвердил передачу.');
    }
    return true;
  }

  async function requestInitialCounter(key, signal) {
    const uuid = TuyaBeaconCodec.buildCounterPing(key, coldPingNumber);
    const report = await radio.publishAndListen(uuid, name, durationMs, firstReceiveMs, signal, data => {
      if (signal.aborted) return false;
      const observedReport = recordAdvertisement(data, key);
      return Number.isInteger(observedReport?.number);
    });
    return transmissionSucceeded(report, signal);
  }

  async function transmit(reservation, build, signal, onAdvertisement) {
    let uuid;
    try {
      uuid = build(reservation.number);
    } catch (error) {
      await release(reservation);
      throw error;
    }
    if (signal.aborted) {
      await release(reservation);
      return false;
    }
    const report = onAdvertisement
      ? await radio.publishAndListen(uuid, name, durationMs, firstReceiveMs, signal, onAdvertisement)
      : await radio.publish(uuid, name, durationMs, signal);
    // If the controller might have advertised, keep the reserved number.
    if (report.start_requested === false) await release(reservation);
    return transmissionSucceeded(report, signal);
  }

  async function send(key, {kind, percent}, {signal, superseded, retrySuperseded, onSent}) {
    const build = number => TuyaBeaconCodec.buildFrame(key, number, kind, percent).uuid;
    let reservation;
    try {
      reservation = await reserve(signal, superseded);
    } catch (error) {
      if (!(error instanceof CounterUnavailable)) throw error;
      if (signal.aborted || superseded?.() || !await requestInitialCounter(key, signal)) return;
      reservation = await reserve(signal, superseded);
    }
    if (!reservation) return;
    if (!firstCommand && availability() !== 'silent') {
      if (await transmit(reservation, build, signal)) onSent?.();
      return;
    }

    let lampNumber = null;
    const sent = await transmit(reservation, build, signal, data => {
      if (signal.aborted) return false;
      const report = recordAdvertisement(data, key);
      if (report?.source !== 'lamp' || report.number === null) return false;
      lampNumber = Math.max(lampNumber ?? 0, report.number);
      return lampNumber === reservation.number;
    });
    if (!sent) return;
    firstCommand = false;

    if (lampNumber !== reservation.number && Math.max(reservation.number, observed?.number ?? 0) < maxCounter) {
      const retry = await reserve(signal, retrySuperseded);
      if (retry) {
        if (retrySuperseded?.()) await release(retry);
        else await transmit(retry, build, signal);
      }
    }
    if (!signal.aborted) onSent?.();
  }

  function remember(report, onCounter) {
    if (report.number < (observed?.number ?? 0)) return;
    if (report.number === observed?.number && (observed.source === 'lamp' || report.source === 'controller')) return;
    observed = report;
    onCounter?.(report.source);
  }

  function recordAdvertisement(data, key, onCounter) {
    const report = TuyaBeaconCodec.readAirReport(data, key);
    if (!report) return null;
    if (report.source === 'lamp') {
      if (availability() === 'silent') firstCommand = true;
      lastLampReportAt = performance.now();
    }
    if (report.number !== null) remember(report, onCounter);
    return report;
  }

  function watch(key, signal, onCounter) {
    return radio.watch(signal, data => {
      if (signal.aborted) return;
      recordAdvertisement(data, key, onCounter);
    });
  }

  return Object.freeze({
    get connected() { return radio.connected; },
    get availability() { return availability(); },
    async connect() {
      await radio.connect(await TuyaWebUsb.choose());
      resetPresence();
    },
    disconnect() {
      resetPresence();
      return radio.disconnect();
    },
    resetPresence, send, watch,
  });
})();
