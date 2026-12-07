'use strict';

globalThis.TuyaWebUsb = (() => {
  const ASUS = {vendorId: 0x0b05, productId: 0x17cb};
  const HCI_SET_EVENT_MASK = 0x0c01;
  const HCI_RESET = 0x0c03;
  const HCI_LE_SET_EVENT_MASK = 0x2001;
  const HCI_ADVERTISING_PARAMETERS = 0x2006;
  const HCI_ADVERTISING_DATA = 0x2008;
  const HCI_ADVERTISING_ENABLE = 0x200a;
  const HCI_SCAN_PARAMETERS = 0x200b;
  const HCI_SCAN_ENABLE = 0x200c;
  const HCI_READ_SUPPORTED_STATES = 0x201c;
  const COMMAND_TIMEOUT_MS = 2500;
  const ADVERTISING_PARAMETERS = new Uint8Array([
    0xa0, 0, 0xa0, 0, 0x03, 0, 0, // 100 ms, ADV_NONCONN_IND, public address.
    0, 0, 0, 0, 0, 0, 0x07, 0,  // All three advertising channels.
  ]);
  const SCAN_SETUP = [
    [HCI_SET_EVENT_MASK, [0, 0, 0, 0, 0, 0, 0, 0x20]],
    [HCI_LE_SET_EVENT_MASK, [0x02, 0, 0, 0, 0, 0, 0, 0]],
    [HCI_SCAN_PARAMETERS, [0, 0x60, 0, 0x60, 0, 0, 0]], // Passive scan, 60 ms window and interval.
  ];
  const COMMAND_SETUP = Object.freeze({
    requestType: 'class', recipient: 'device', request: 0, value: 0, index: 0,
  });

  function advertisingParameters(uuid, name) {
    if (typeof uuid !== 'string' || !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(uuid)) {
      throw new Error('Для передачи нужен UUID в стандартном формате.');
    }
    if (typeof name !== 'string' || !/^[\x21-\x7e]{1,8}$/.test(name)) {
      throw new Error('Имя адаптера для рассылки должно занимать от 1 до 8 байт.');
    }
    const uuidBytes = uuid.replaceAll('-', '').match(/../g).map(pair => parseInt(pair, 16)).reverse();
    const data = new Uint8Array(32);
    data[0] = 23 + name.length;
    data.set([2, 1, 6, 17, 7, ...uuidBytes, 1 + name.length, 9], 1);
    data.set(new TextEncoder().encode(name), 24);
    return data;
  }

  async function bounded(promise, message) {
    let timer;
    try {
      return await Promise.race([
        promise,
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error(message)), COMMAND_TIMEOUT_MS);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  function delayUntilStop(ms, signal) {
    if (signal.aborted) return Promise.resolve();
    return new Promise(resolve => {
      const finish = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', finish);
        resolve();
      };
      const timer = setTimeout(finish, ms);
      signal.addEventListener('abort', finish, {once: true});
    });
  }

  function parseAdvertisingData(event) {
    const packets = [];
    let offset = 4;
    for (let index = 0; index < event[3]; index++) {
      if (event.length - offset < 10) return [];
      const length = event[offset + 8];
      const start = offset + 9;
      const end = start + length;
      if (length > 31 || end >= event.length) return [];
      packets.push(event.subarray(start, end));
      offset = end + 1; // One RSSI byte follows the advertising data.
    }
    return offset === event.length ? packets : [];
  }

  return class TuyaWebUsb {
    #device = null;
    #pending = null;
    #readerError = null;
    #readerGeneration = 0;
    #opening = false;
    #closing = false;
    #active = null;
    #onAdvertisement = null;
    #scanPrepared = false;
    #concurrentScan = null;

    static async choose() {
      if (!globalThis.navigator?.usb) {
        throw new Error('Этой странице нужен WebUSB в Chrome или Edge.');
      }
      return navigator.usb.requestDevice({filters: [ASUS]});
    }

    get connected() {
      return Boolean(this.#device?.opened && !this.#readerError && !this.#opening && !this.#closing);
    }

    async connect(device) {
      if (this.#opening || this.#closing || this.#active) {
        throw new Error('Дождитесь завершения текущей операции с адаптером.');
      }
      if (this.connected && this.#device === device) return;

      const configuration = device?.configurations.find(item => item.configurationValue === 1);
      const usbInterface = configuration?.interfaces.find(item => item.interfaceNumber === 0);
      const alternate = usbInterface?.alternates.find(item => item.alternateSetting === 0);
      const endpoint = alternate?.endpoints.find(item =>
        item.endpointNumber === 1 && item.direction === 'in' && item.type === 'interrupt');
      if (device?.vendorId !== ASUS.vendorId || device?.productId !== ASUS.productId
        || device.deviceClass !== 0xff || alternate?.interfaceClass !== 0xff || !endpoint) {
        throw new Error('Нужен проверенный ASUS USB-BT400 с интерфейсом WinUSB.');
      }

      this.#opening = true;
      try {
        if (this.#device) await this.#closeDevice();
        this.#device = device;
        if (!device.opened) await device.open();
        if (device.configuration?.configurationValue !== 1) await device.selectConfiguration(1);
        await device.claimInterface(0);
        const current = device.configuration.interfaces.find(item => item.interfaceNumber === 0);
        if (current.alternate.alternateSetting !== 0) await device.selectAlternateInterface(0, 0);
        void this.#readEvents(device, endpoint, ++this.#readerGeneration);
        await this.#command(HCI_RESET);
        if (this.#readerError) throw this.#readerError;
      } catch (error) {
        await this.#closeDevice();
        throw new Error('ASUS не открылся через WebUSB. Закройте помощник Tuya и проверьте драйвер WinUSB. ' + error.message);
      } finally {
        this.#opening = false;
      }
    }

    async disconnect() {
      if (this.#opening || this.#closing) return;
      this.#closing = true;
      try {
        if (this.#active) {
          this.#active.stop.abort();
          // The caller handles its own error. Always close the USB device.
          await this.#active.done.catch(() => {});
        }
        await this.#closeDevice();
      } finally {
        this.#closing = false;
      }
    }

    async publish(uuid, localName, durationMs, signal) {
      if (!this.connected) throw new Error('Сначала подключите ASUS.');
      if (this.#active) throw new Error('Дождитесь завершения отправки предыдущей команды.');
      if (!Number.isFinite(durationMs) || durationMs < 100 || durationMs > 30000) {
        throw new Error('Время рассылки должно быть от 100 до 30 000 мс.');
      }
      const data = advertisingParameters(uuid, localName);
      return this.#runJob(signal, stop => this.#broadcast(data, durationMs, stop.signal));
    }

    async watch(signal, onAdvertisement) {
      if (!this.connected) throw new Error('Сначала подключите ASUS.');
      if (this.#active) throw new Error('Дождитесь завершения текущей операции с адаптером.');
      if (typeof onAdvertisement !== 'function') throw new TypeError('Нужен обработчик пакетов BLE.');
      return this.#runJob(signal, stop => this.#watch(stop, onAdvertisement));
    }

    async publishAndListen(uuid, localName, txMs, postMs, signal, onAdvertisement) {
      if (!this.connected || this.#active) throw new Error('Для отправки нужен свободный адаптер ASUS.');
      if (!Number.isFinite(txMs) || txMs < 100 || txMs > 30000
        || !Number.isFinite(postMs) || postMs < 0 || postMs > 15000) {
        throw new Error('Некорректное время передачи или поиска ответа.');
      }
      if (typeof onAdvertisement !== 'function') throw new TypeError('Нужен обработчик пакетов BLE.');
      const data = advertisingParameters(uuid, localName);
      return this.#runJob(signal, stop => this.#broadcastAndListen(data, txMs, postMs, stop.signal, onAdvertisement));
    }

    async #runJob(signal, run) {
      const job = {stop: new AbortController()};
      const abort = () => job.stop.abort();
      if (signal?.aborted) abort();
      signal?.addEventListener('abort', abort, {once: true});
      this.#active = job;
      job.done = Promise.resolve().then(() => run(job.stop));
      try {
        return await job.done;
      } finally {
        this.#active = null;
        signal?.removeEventListener('abort', abort);
      }
    }

    async #broadcast(data, durationMs, signal, {onStarted, closeOnError = true} = {}) {
      const report = {
        start_requested: false, controller_reported_started: false, controller_confirmed_stop: false,
      };

      try {
        if (signal.aborted) return report;
        await this.#command(HCI_ADVERTISING_PARAMETERS, ADVERTISING_PARAMETERS);
        await this.#command(HCI_ADVERTISING_DATA, data);
        if (signal.aborted) return report;

        report.start_requested = true;
        await this.#command(HCI_ADVERTISING_ENABLE, [1], onStarted);
        report.controller_reported_started = true;
        await delayUntilStop(durationMs, signal);
      } catch (error) {
        report.error = error.message;
        if (Number.isInteger(error.hciStatus)) report.hci_status = error.hciStatus;
      } finally {
        if (report.start_requested) {
          try {
            // An unacknowledged Enable can leave a late event with the same opcode.
            if (report.controller_reported_started) {
              await this.#command(HCI_ADVERTISING_ENABLE, [0]).catch(() => this.#resetAfterFailure());
            } else {
              await this.#resetAfterFailure();
            }
            report.controller_confirmed_stop = true;
          } catch (_) {
            report.error = 'Остановка рассылки не подтверждена. Переподключите ASUS.';
          }
        }
        if (report.error && closeOnError) await this.#closeDevice();
      }
      return report;
    }

    async #prepareScan(signal) {
      if (this.#scanPrepared) return;
      for (const [opcode, parameters] of SCAN_SETUP) {
        if (signal.aborted) return;
        await this.#command(opcode, parameters);
      }
      this.#scanPrepared = true;
    }

    async #stopScan(enabled) {
      try {
        if (enabled) {
          await this.#command(HCI_SCAN_ENABLE, [0, 0]).catch(() => this.#resetAfterFailure());
        } else {
          // An unconfirmed enable may still have started the scanner.
          await this.#resetAfterFailure();
        }
      } catch (error) {
        await this.#closeDevice();
        throw new Error('ASUS не подтвердил остановку сканирования. Переподключите адаптер.', {cause: error});
      }
    }

    async #broadcastAndListen(data, txMs, postMs, signal, onAdvertisement) {
      let report = {start_requested: false};
      if (signal.aborted) return report;
      const stopReceiving = new AbortController();
      const stopSending = new AbortController();
      const stopExchange = () => {
        stopReceiving.abort();
        stopSending.abort();
      };
      let enableAttempted = false;
      let enabled = false;
      let accepting = false;
      let callbackError;

      const enableScan = async () => {
        await this.#prepareScan(signal);
        if (signal.aborted) return;
        enableAttempted = true;
        await this.#command(HCI_SCAN_ENABLE, [1, 0]);
        enabled = true;
      };
      const disableScan = async () => {
        if (!enableAttempted) return;
        enableAttempted = false;
        await this.#stopScan(enabled);
        enabled = false;
      };
      const broadcast = () => this.#broadcast(data, txMs, stopSending.signal, {
        onStarted: () => { accepting = true; },
        closeOnError: false,
      });

      signal.addEventListener('abort', stopExchange, {once: true});
      this.#onAdvertisement = raw => {
        if (!accepting || !enableAttempted || stopReceiving.signal.aborted) return;
        try {
          if (onAdvertisement(raw) === true) stopExchange();
        } catch (error) {
          callbackError = error;
          stopExchange();
        }
      };
      try {
        if (this.#concurrentScan === null) {
          const states = await this.#command(HCI_READ_SUPPORTED_STATES).catch(() => null);
          if (this.#readerError) throw this.#readerError;
          this.#concurrentScan = Boolean(states?.length === 8 && (states[1] & 1));
        }
        if (this.#concurrentScan) await enableScan();
        report = await broadcast();
        // Fall back only if the controller explicitly rejected combined RX/TX before transmission.
        if (enabled && report.hci_status === 0x0c && !report.controller_reported_started
          && (!report.start_requested || report.controller_confirmed_stop) && !signal.aborted) {
          await disableScan();
          this.#concurrentScan = false;
          report = await broadcast();
        }
        if (report.error) {
          if (report.start_requested && !report.controller_confirmed_stop) {
            enableAttempted = false;
            await this.#closeDevice();
          }
          return report;
        }
        if (report.controller_reported_started && !stopReceiving.signal.aborted && postMs > 0) {
          if (!enabled) await enableScan();
          await delayUntilStop(postMs, stopReceiving.signal);
        }
        if (this.#readerError) throw this.#readerError;
        if (callbackError) throw callbackError;
      } catch (error) {
        report.error = error.message;
      } finally {
        this.#onAdvertisement = null;
        signal.removeEventListener('abort', stopExchange);
        try {
          await disableScan();
        } catch (error) {
          report.error = error.message;
        }
        if (this.#readerError) await this.#closeDevice();
      }
      return report;
    }

    async #watch(stop, onAdvertisement) {
      const {signal} = stop;
      let enableAttempted = false;
      let enabled = false;
      let callbackError;
      this.#onAdvertisement = data => {
        if (signal.aborted || !enableAttempted) return;
        try {
          onAdvertisement(data);
        } catch (error) {
          callbackError = error;
          stop.abort();
        }
      };

      try {
        await this.#prepareScan(signal);
        if (signal.aborted) return;
        enableAttempted = true;
        await this.#command(HCI_SCAN_ENABLE, [1, 0]);
        enabled = true;
        if (!signal.aborted) {
          await new Promise(resolve => signal.addEventListener('abort', resolve, {once: true}));
        }
        if (this.#readerError) throw this.#readerError;
        if (callbackError) throw callbackError;
      } finally {
        this.#onAdvertisement = null;
        if (enableAttempted) await this.#stopScan(enabled);
        if (this.#readerError) await this.#closeDevice();
      }
    }

    async #resetAfterFailure() {
      this.#scanPrepared = false;
      if (!this.#readerError) return this.#command(HCI_RESET);
      // Try to stop the controller even if incoming USB transfers have failed.
      await bounded(this.#writeCommand(HCI_RESET, []), 'ASUS не ответил при остановке.');
      throw this.#readerError;
    }

    async #closeDevice() {
      const device = this.#device;
      this.#device = null;
      this.#readerError = null;
      this.#scanPrepared = false;
      this.#concurrentScan = null;
      this.#readerGeneration++;
      this.#pending?.reject(new Error('ASUS отключён.'));
      if (device?.opened) {
        await bounded(device.close(), 'ASUS не завершил USB-сеанс вовремя.').catch(() => {});
      }
    }

    async #command(opcode, parameters = [], onComplete) {
      if (this.#readerError) throw this.#readerError;
      if (this.#pending) throw new Error('Предыдущая команда USB ещё выполняется.');
      let pending;
      const response = new Promise((resolve, reject) => {
        pending = {opcode, onComplete, resolve, reject};
        this.#pending = pending;
      });
      try {
        const [returnParameters] = await bounded(Promise.all([response, this.#writeCommand(opcode, parameters)]),
          'ASUS не подтвердил команду ' + opcode.toString(16).padStart(4, '0') + '.');
        return returnParameters;
      } finally {
        this.#pending = null;
      }
    }

    async #writeCommand(opcode, parameters) {
      const bytes = new Uint8Array([opcode & 0xff, opcode >> 8, parameters.length, ...parameters]);
      const result = await this.#device.controlTransferOut(COMMAND_SETUP, bytes);
      if (result.status !== 'ok' || result.bytesWritten !== bytes.length) {
        throw new Error('ASUS не принял USB-команду.');
      }
    }

    async #readEvents(device, endpoint, generation) {
      let buffered = new Uint8Array(0);
      try {
        while (this.#readerGeneration === generation && device.opened) {
          const result = await device.transferIn(endpoint.endpointNumber, endpoint.packetSize);
          if (this.#readerGeneration !== generation) return;
          if (result.status !== 'ok' || !result.data) throw new Error('ASUS прервал чтение USB.');
          const {buffer, byteOffset, byteLength} = result.data;
          const bytes = new Uint8Array(buffer, byteOffset, byteLength);
          const combined = new Uint8Array(buffered.length + bytes.length);
          combined.set(buffered);
          combined.set(bytes, buffered.length);
          let offset = 0;
          while (combined.length - offset >= 2 && combined.length - offset >= 2 + combined[offset + 1]) {
            const end = offset + 2 + combined[offset + 1];
            this.#handleEvent(combined.subarray(offset, end));
            offset = end;
          }
          buffered = combined.slice(offset);
        }
      } catch (error) {
        if (this.#readerGeneration !== generation) return;
        this.#readerError = error;
        this.#pending?.reject(error);
        this.#active?.stop.abort();
      }
    }

    #handleEvent(event) {
      if (this.#onAdvertisement && event.length >= 4 && event[0] === 0x3e && event[2] === 0x02) {
        for (const data of parseAdvertisingData(event)) this.#onAdvertisement(data);
        return;
      }
      if (!this.#pending || event.length < 6) return;
      const complete = event[0] === 0x0e;
      if (!complete && event[0] !== 0x0f) return;
      const opcodeOffset = complete ? 3 : 4;
      const opcode = event[opcodeOffset] | event[opcodeOffset + 1] << 8;
      if (opcode !== this.#pending.opcode) return;
      const status = event[complete ? 5 : 2];
      if (status !== 0) {
        const error = new Error('ASUS отклонил HCI-команду, код ' + status + '.');
        error.hciStatus = status;
        this.#pending.reject(error);
      } else if (complete) {
        this.#pending.onComplete?.();
        this.#pending.resolve(event.subarray(6));
      }
    }
  };
})();
