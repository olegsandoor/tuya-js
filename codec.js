'use strict';

globalThis.TuyaBeaconCodec = (() => {
  const MAC = Uint8Array.of(0xdc, 0x23, 0x4e, 0xc4, 0x3b, 0x81);
  const CONTROLLER_NAME = new TextEncoder().encode('3CNOxDuB');
  const DELTA = 0x9e3779b9;
  const KEY_CHECKS = [
    '1EFF07D004DC234EC43B81000000310317DF41070665B983442A6424B5E34D',
    '1EFF07D004DC234EC43B81000001D698532851757D3F6962F6205D36DB36BC',
  ].map(bytesFromHex);

  function bytesFromHex(text) {
    return Uint8Array.from(text.match(/../g), pair => parseInt(pair, 16));
  }

  function crc8(bytes) {
    let crc = 0;
    for (const byte of bytes) {
      crc ^= byte;
      for (let bit = 0; bit < 8; bit++) crc = ((crc << 1) ^ ((crc & 128) ? 7 : 0)) & 255;
    }
    return crc;
  }

  function uint32BE(bytes, at = 0) {
    return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(at, false);
  }

  function isKey(bytes) {
    return bytes instanceof Uint8Array && bytes.length === 16;
  }

  function keyBytes(value) {
    const bytes = new TextEncoder().encode(value);
    if (!isKey(bytes)) {
      bytes.fill(0);
      throw new Error('Ключ должен занимать ровно 16 байт UTF-8.');
    }
    return bytes;
  }

  function mx(z, y, sum, word) {
    return ((((z >>> 5) ^ (y << 2)) + ((y >>> 3) ^ (z << 4))) ^ ((sum ^ y) + (word ^ z))) >>> 0;
  }

  function cipher(block, key, decrypting) {
    const words = new Uint32Array(4);
    const keys = new Uint32Array(4);
    for (let i = 0; i < 4; i++) {
      words[i] = uint32BE(block, 4 * i);
      keys[i] = uint32BE(key, 4 * i);
    }
    if (decrypting) {
      let sum = (19 * DELTA) >>> 0;
      let y = words[0];
      for (let round = 0; round < 19; round++) {
        const e = (sum >>> 2) & 3;
        for (let p = 3; p > 0; p--) {
          words[p] = (words[p] - mx(words[p - 1], y, sum, keys[(p & 3) ^ e])) >>> 0;
          y = words[p];
        }
        words[0] = (words[0] - mx(words[3], y, sum, keys[e])) >>> 0;
        y = words[0];
        sum = (sum - DELTA) >>> 0;
      }
    } else {
      let sum = 0;
      let z = words[3];
      for (let round = 0; round < 19; round++) {
        sum = (sum + DELTA) >>> 0;
        const e = (sum >>> 2) & 3;
        for (let p = 0; p < 3; p++) {
          words[p] = (words[p] + mx(z, words[p + 1], sum, keys[(p & 3) ^ e])) >>> 0;
          z = words[p];
        }
        words[3] = (words[3] + mx(z, words[0], sum, keys[3 ^ e])) >>> 0;
        z = words[3];
      }
    }
    const result = new Uint8Array(16);
    const view = new DataView(result.buffer);
    for (let i = 0; i < 4; i++) view.setUint32(4 * i, words[i], false);
    words.fill(0);
    keys.fill(0);
    return result;
  }

  function forEachAdField(raw, visit) {
    if (!(raw instanceof Uint8Array)) return false;
    for (let offset = 0; offset < raw.length;) {
      const length = raw[offset];
      if (length === 0) return !raw.subarray(offset).some(byte => byte !== 0);
      const end = offset + length + 1;
      if (end > raw.length || visit(raw[offset + 1], raw.subarray(offset + 2, end)) === false) return false;
      offset = end;
    }
    return true;
  }

  function isLampField(type, data) {
    return type === 0xff && data.length === 29 && data[0] === 7 && data[1] === 0xd0;
  }

  function lampManufacturerData(raw) {
    let lampData = null;
    const valid = forEachAdField(raw, (type, data) => {
      if (isLampField(type, data)) {
        if (lampData) return false;
        lampData = data;
      }
    });
    return valid ? lampData : null;
  }

  function readLampReport(data, key) {
    if (!data || !isKey(key) || (data[2] & 63) !== 4 || !MAC.every((byte, i) => byte === data[i + 3])) return null;
    const plain = cipher(data.subarray(13), key, true);
    try {
      if (uint32BE(data, 9) !== uint32BE(plain)
        || (plain[15] & 128) || crc8(plain.subarray(0, 14)) !== plain[14]) return null;
      const subtype = plain[4];
      if (subtype === 0x00) return {subtype, number: plain[5] * 65536 + plain[6] * 256 + plain[7]};
      if (subtype === 0x02) return {subtype, number: null};
      return null;
    } finally { plain.fill(0); }
  }

  function matchesKeyPacket(raw, key) {
    return readLampReport(lampManufacturerData(raw), key)?.subtype === 0x02;
  }

  function verifyKey(key) {
    return KEY_CHECKS.every(packet => matchesKeyPacket(packet, key));
  }

  function isSingleDataPoint(plain) {
    const id = plain[5];
    const type = plain[6];
    const length = plain[7];
    if (!id || length < 1 || length > 6 || plain.subarray(8 + length, 14).some(byte => byte !== 0)) return false;
    switch (type) {
      case 0: return true;
      case 1: return length === 1 && plain[8] <= 1;
      case 2: return length === 4;
      case 4: return length === 1;
      default: return false;
    }
  }

  function readControllerNumber(uuid, key) {
    // The service UUID is already in ciphertext byte order on the air.
    const plain = cipher(uuid, key, true);
    try {
      if (plain[0] !== 0x07 || plain[1] !== crc8(MAC) || plain[15] !== 0
        || crc8(plain.subarray(1, 14)) !== plain[14] || !isSingleDataPoint(plain)) return null;
      return (plain[2] * 65536 + plain[3] * 256 + plain[4]) || null;
    } finally { plain.fill(0); }
  }

  function readAirReport(raw, key) {
    if (!isKey(key) || !(raw instanceof Uint8Array) || raw.length > 31) return null;
    let lampData;
    let localName;
    let uuid;
    const valid = forEachAdField(raw, (type, data) => {
      if (isLampField(type, data)) {
        if (lampData) return false;
        lampData = data;
      } else if (type === 0x08 || type === 0x09) {
        if (localName || type !== 0x09) return false;
        localName = data;
      } else if (type === 0x06 || type === 0x07) {
        if (uuid || data.length !== 16) return false;
        uuid = data;
      }
    });
    if (!valid) return null;
    if (lampData) {
      const report = readLampReport(lampData, key);
      return report ? {number: report.number, source: 'lamp'} : null;
    }
    if (!uuid || localName?.length !== CONTROLLER_NAME.length
      || !localName.every((byte, index) => byte === CONTROLLER_NAME[index])) return null;
    const number = readControllerNumber(uuid, key);
    return number === null ? null : {number, source: 'controller'};
  }

  function downlinkUuid(key, number, command, params) {
    if (!isKey(key)) throw new Error('Для команды нужен ключ из 16 байт.');
    if (!Number.isInteger(number) || number < 1 || number > 0xffffff) {
      throw new Error('Номер команды должен быть целым числом от 1 до 16777215.');
    }
    const plain = new Uint8Array(16);
    plain.set([command, crc8(MAC), number >>> 16, number >>> 8, number]);
    plain.set(params, 5);
    plain[14] = crc8(plain.subarray(1, 14));
    const encrypted = cipher(plain, key, false);
    plain.fill(0);
    const hex = Array.from(encrypted.reverse(), byte => byte.toString(16).padStart(2, '0')).join('').toUpperCase();
    encrypted.fill(0);
    return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
  }

  function buildCounterPing(key, number) {
    return downlinkUuid(key, number, 0x03, [0x02]);
  }

  function buildFrame(key, number, kind, percent) {
    let params;
    if (kind === 'on' || kind === 'off') {
      params = [1, 1, 1, kind === 'on' ? 1 : 0];
    } else if (kind === 'brightness') {
      if (!Number.isInteger(percent) || percent < 1 || percent > 100) {
        throw new Error('Яркость должна быть целым числом от 1 до 100%.');
      }
      const level = percent * 10;
      params = [3, 2, 4, 0, 0, level >>> 8, level & 255];
    } else {
      throw new Error('Неизвестная команда.');
    }
    return {uuid: downlinkUuid(key, number, 0x07, params)};
  }

  function selfTest() {
    const key = keyBytes('0123456789abcdef');
    const keyPacket = bytesFromHex('1EFF07D004DC234EC43B81000004D3AFAB3B47CF7FD3018F5D07A53AE4992A');
    try {
      return buildCounterPing(key, 3) === '45D42700-FBD3-7E42-6277-F01E48EE2AA9'
        && buildFrame(key, 4, 'on').uuid === '41CBE141-A320-E695-A160-E57752EBF89D'
        && buildFrame(key, 10031, 'brightness', 50).uuid === 'BA97BF92-9F61-89E2-E34C-A4CBFDB8E6E0'
        && matchesKeyPacket(keyPacket, key);
    } finally { key.fill(0); }
  }

  return Object.freeze({keyBytes, verifyKey, buildFrame, buildCounterPing, readAirReport, selfTest});
})();
