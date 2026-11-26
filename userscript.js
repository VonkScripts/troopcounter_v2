// ==UserScript==
// @name         Troopcounter
// @namespace    https://troopcounter.example
// @version      1.3.2
// @description  Share your Grepolis troops with your team, encrypted. Reads only what the game already has in memory.
// @match        https://*.grepolis.com/game/*
// @match        https://troopcounter.example/*
// @connect      troopcounter.example
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_deleteValue
// @grant        GM_addValueChangeListener
// @grant        GM_xmlhttpRequest
// @grant        unsafeWindow
// @run-at       document-end
// ==/UserScript==

/*
 * TROOPCOUNTER
 *
 * SOURCE CODE FOR REVIEW
 *   Not live yet: the server and domain follow after approval. https://troopcounter.example is a placeholder.
 *
 * WHAT IT DOES
 *   Members of a team share their troop counts. A click on "Update my troops now" reads your troops
 *   from the game page, encrypts them on your computer and uploads them to the Troopcounter server.
 *   Opening the window or clicking "Refresh" downloads the team's troops and decrypts them.
 *
 * WHAT IT READS FROM THE GAME  (section 1)
 *   Player: id, name, alliance, world, culture level, culture points, points needed for the next level,
 *   extra town slots.
 *   Per town: id, name, points, island position, sea, god, wall level, phalanx and battering ram research,
 *   troops at home, troops outside the town, support in the town.
 *
 * WHERE DATA GOES
 *   To https://troopcounter.example/api, encrypted with the team key (section 3).
 *
 * WHY IT ALSO RUNS ON https://troopcounter.example
 *   You join a team on the website. There the script copies your team list to Tampermonkey so the game
 *   tab knows your team (section 7).
 *
 * SECTIONS
 *
 *    0. Settings
 *    1. Reading the game
 *    2. The data that is shared
 *    3. Encryption
 *    4. Talking to the Troopcounter server
 *    5. What the script remembers
 *    6. When data is sent and fetched
 *    7. The link with the website
 *    8. The window in the game
 *    9. Teammates' troops in the map tooltip
 *   10. Texts (translations)
 *   11. Start
 */

(() => {
  'use strict';

  /* ====================================================================================================
   * 0. SETTINGS
   *
   * The addresses of the Troopcounter website and server.
   * ==================================================================================================== */

  /** The Troopcounter website. */
  const SITE_URL = 'https://troopcounter.example';
  /** The only server this script sends data to. */
  const API_URL = 'https://troopcounter.example/api';
  /** Where the unit pictures shown in the window come from. */
  const IMG_BASE = SITE_URL + '/img';
  const SCRIPT_VERSION = '1.3.2';

  /* ====================================================================================================
   * 1. READING THE GAME
   *
   * Reads the player's data from what the game already has in memory (window.Game, window.ITowns,
   * window.MM). collect() below lists every value that is read.
   * ==================================================================================================== */

  /**
   * Read one value from the game. If reading it fails, or it is missing, `fallback` is returned instead.
   * (A game update could rename something; then that one value is missing instead of the script breaking.)
   */
  function readOrDefault(read, fallback) {
    try {
      const value = read();
      if (value === undefined || value === null) return fallback;
      return value;
    } catch {
      return fallback;
    }
  }

  /** A number from the game, or `fallback` when it is missing or not a number. */
  function toNumber(value, fallback = 0) {
    if (value === null || value === '') return fallback;

    const asNumber = Number(value);
    if (!Number.isFinite(asNumber)) return fallback;
    return asNumber;
  }

  /** { sword: 50, archer: 0 }  ->  { sword: 50 }   (whole numbers above zero only) */
  function unitCounts(gameUnits) {
    const result = {};
    if (!gameUnits || typeof gameUnits !== 'object') return result;

    for (const [unitId, amount] of Object.entries(gameUnits)) {
      const count = Math.floor(toNumber(amount));
      if (count > 0) {
        result[unitId] = count;
      }
    }

    return result;
  }

  /** The `attributes` of a game model (buildings, researches), or {} when there are none. */
  function attributesOf(read) {
    const empty = {};
    return readOrDefault(() => read().attributes ?? empty, empty);
  }

  /** True when the game has loaded far enough to read the player. */
  function isReady(game) {
    return readOrDefault(() => {
      const playerId = game.Game?.player_id;
      if (!playerId || !game.Game?.world_id || !game.ITowns?.getTowns || !game.MM?.getModels) return false;

      const models = game.MM.getModels();
      const playerLoaded = !!models.Player?.[playerId]?.attributes;
      const hasTowns = Object.keys(game.ITowns.getTowns()).length > 0;
      return playerLoaded && hasTowns;
    }, false);
  }

  /** Resolves true once the game is ready (checked every half second). Gives up (false) after 5 minutes. */
  function waitForGame(game, timeoutMs = 5 * 60_000, checkEveryMs = 500) {
    return new Promise((resolve) => {
      const startedAt = Date.now();

      const check = () => {
        if (isReady(game)) {
          resolve(true);
        } else if (Date.now() - startedAt > timeoutMs) {
          resolve(false);
        } else {
          setTimeout(check, checkEveryMs);
        }
      };

      check();
    });
  }

  /** Read one town. */
  function readTown(town, townModels) {
    const id = toNumber(town.id, NaN);
    if (!Number.isFinite(id)) return null;

    const position = townModels[id]?.attributes ?? {}; // where the town is on the map, and its sea
    const buildings = attributesOf(() => town.buildings());
    const research = attributesOf(() => town.researches());
    const god = readOrDefault(() => town.god(), null);

    return {
      id,
      name: readOrDefault(() => String(town.name ?? ''), ''),
      // position on the map (abs_x / abs_y)
      x: toNumber(position.abs_x),
      y: toNumber(position.abs_y),
      sea: toNumber(position.sea_id),
      points: readOrDefault(() => toNumber(town.getPoints()), 0),
      god: typeof god === 'string' && god !== '' ? god : null,
      wall: toNumber(buildings.wall),
      phalanx: !!research.phalanx,
      ram: !!research.ram,
      home: readOrDefault(() => unitCounts(town.units()), {}), // own troops in the town
      away: readOrDefault(() => unitCounts(town.unitsOuter()), {}), // own troops outside the town
      support: readOrDefault(() => unitCounts(town.unitsSupport()), {}), // other towns' troops supporting this town
    };
  }

  /** Read the player and all their towns. Returns null while the game is still loading. */
  function collect(game, now = Date.now) {
    try {
      if (!isReady(game)) return null;

      const gameInfo = game.Game; // player id, player name, world
      const models = game.MM.getModels();
      const player = models.Player?.[gameInfo.player_id]?.attributes ?? {}; // alliance, culture
      const townModels = models.Town ?? {}; // position and sea of each town
      const gameTowns = game.ITowns.getTowns(); // the towns with their troops

      const towns = [];
      for (const gameTown of Object.values(gameTowns)) {
        try {
          const town = readTown(gameTown, townModels);
          if (town) towns.push(town);
        } catch {
          // one broken town must not break the rest
        }
      }

      let alliance = null;
      if (typeof player.alliance_name === 'string' && player.alliance_name !== '') {
        alliance = player.alliance_name;
      }

      return {
        playerId: toNumber(gameInfo.player_id),
        name: String(gameInfo.player_name ?? ''),
        alliance,
        world: String(gameInfo.world_id),
        cultureLevel: toNumber(player.cultural_step),
        cp: toNumber(player.cultural_points),
        cpNext: toNumber(player.needed_cultural_points_for_next_step),
        extraTownSlots: toNumber(player.additional_town_count),
        capturedAt: now(),
        towns,
      };
    } catch {
      return null;
    }
  }

  /* ====================================================================================================
   * 2. THE DATA THAT IS SHARED
   *
   * What one player uploads. The script works with a readable object (player + list of towns, see
   * collect()). Just before encrypting, toCompact() writes the same data as short arrays, so the
   * upload is smaller; fromCompact() turns a team mate's arrays back into the readable object.
   *
   * The units and gods the data format knows, in a fixed order. To save space a town's troops are
   * stored as "position in this list + count" instead of the unit's name.
   * ==================================================================================================== */

  /** { sword: 50, bireme: 20 }  ->  [0, 50, 23, 20]   (position in UNITS, count, position, count, ...) */
  function compactCounts(counts) {
    const result = [];

    for (const [unitId, count] of Object.entries(counts)) {
      if (!Number.isFinite(count) || count <= 0) continue;

      const position = UNIT_INDEX.get(unitId);
      if (position !== undefined) {
        result.push(position, Math.floor(count));
      } else {
        result.push(unitId, Math.floor(count)); // a unit we have no position for yet: keep its name
      }
    }

    return result;
  }

  /** [0, 50, 23, 20]  ->  { sword: 50, bireme: 20 }   (the reverse of compactCounts) */
  function expandCounts(compact) {
    const result = {};
    if (!Array.isArray(compact)) return result;

    for (let i = 0; i + 1 < compact.length; i += 2) {
      const unit = compact[i];
      const count = Number(compact[i + 1]);

      let unitId;
      if (typeof unit === 'number') {
        unitId = UNIT_IDS[unit];
      } else if (typeof unit === 'string') {
        unitId = unit.slice(0, 40);
      }

      if (unitId && Number.isFinite(count) && count > 0) {
        result[unitId] = count;
      }
    }

    return result;
  }

  /** The readable object -> the compact shape. This is what gets encrypted. */
  function toCompact(player) {
    const playerFields = [
      player.playerId, // 0
      player.name, // 1
      player.alliance, // 2
      player.world, // 3
      player.cultureLevel, // 4
      player.cp, // 5
      player.cpNext, // 6
      player.extraTownSlots, // 7
      player.capturedAt, // 8
    ];

    const towns = player.towns.map((town) => {
      // phalanx and battering ram research in one number: 1 = phalanx, 2 = ram, 3 = both
      let research = 0;
      if (town.phalanx) research += 1;
      if (town.ram) research += 2;

      return [
        town.id, // 0
        town.name, // 1
        town.x, // 2
        town.y, // 3
        town.sea, // 4
        town.points, // 5
        Math.max(0, GODS.indexOf(town.god)), // 6  position in GODS, 0 = no god
        town.wall, // 7
        research, // 8
        compactCounts(town.home), // 9
        compactCounts(town.away), // 10
        compactCounts(town.support), // 11
      ];
    });

    return { v: 1, p: playerFields, t: towns };
  }

  /** A number, or 0 when it is not one. */
  function numberOrZero(value) {
    const asNumber = Number(value);
    return Number.isFinite(asNumber) ? asNumber : 0;
  }

  /** A text of at most 200 characters, or '' when it is not text. */
  function shortText(value) {
    return typeof value === 'string' ? value.slice(0, 200) : '';
  }

  /** The reverse of toCompact(). The data comes from other team members, so every field is checked and cut to size. */
  function fromCompact(raw) {
    const compact = raw;
    if (!compact || compact.v !== 1 || !Array.isArray(compact.p) || !Array.isArray(compact.t)) {
      throw new Error('not a player payload');
    }

    const playerFields = compact.p;
    const towns = compact.t.filter(Array.isArray).map((town) => {
      const research = numberOrZero(town[8]);
      return {
        id: numberOrZero(town[0]),
        name: shortText(town[1]),
        x: numberOrZero(town[2]),
        y: numberOrZero(town[3]),
        sea: numberOrZero(town[4]),
        points: numberOrZero(town[5]),
        god: GODS[numberOrZero(town[6])] ?? null,
        wall: numberOrZero(town[7]),
        phalanx: (research & 1) === 1,
        ram: (research & 2) === 2,
        home: expandCounts(town[9]),
        away: expandCounts(town[10]),
        support: expandCounts(town[11]),
      };
    });

    return {
      playerId: numberOrZero(playerFields[0]),
      name: shortText(playerFields[1]),
      alliance: typeof playerFields[2] === 'string' ? shortText(playerFields[2]) : null,
      world: shortText(playerFields[3]),
      cultureLevel: numberOrZero(playerFields[4]),
      cp: numberOrZero(playerFields[5]),
      cpNext: numberOrZero(playerFields[6]),
      extraTownSlots: numberOrZero(playerFields[7]),
      capturedAt: numberOrZero(playerFields[8]),
      towns,
    };
  }

  /** Add the counts of `add` to `into`. */
  function addCounts(into, add) {
    for (const [unitId, count] of Object.entries(add)) {
      into[unitId] = (into[unitId] ?? 0) + count;
    }
    return into;
  }

  /** Sum of a player's own troops over all towns. own = home + away. (Support in a town belongs to someone else's total.) */
  function playerTotals(player) {
    const home = {};
    const away = {};
    for (const town of player.towns) {
      addCounts(home, town.home);
      addCounts(away, town.away);
    }
    const own = addCounts({ ...home }, away);
    return { home, away, own };
  }

  /** APPEND ONLY: the position of a unit in this list is part of the stored data format. */
  const UNITS = [
    { id: 'sword', kind: 'land' },
    { id: 'slinger', kind: 'land' },
    { id: 'archer', kind: 'land' },
    { id: 'hoplite', kind: 'land' },
    { id: 'rider', kind: 'land' },
    { id: 'chariot', kind: 'land' },
    { id: 'catapult', kind: 'land' },
    { id: 'minotaur', kind: 'myth' },
    { id: 'manticore', kind: 'myth' },
    { id: 'zyklop', kind: 'myth' },
    { id: 'harpy', kind: 'myth' },
    { id: 'medusa', kind: 'myth' },
    { id: 'centaur', kind: 'myth' },
    { id: 'pegasus', kind: 'myth' },
    { id: 'cerberus', kind: 'myth' },
    { id: 'fury', kind: 'myth' },
    { id: 'griffin', kind: 'myth' },
    { id: 'calydonian_boar', kind: 'myth' },
    { id: 'satyr', kind: 'myth' },
    { id: 'spartoi', kind: 'myth' },
    { id: 'ladon', kind: 'myth' },
    { id: 'godsent', kind: 'myth' },
    { id: 'big_transporter', kind: 'naval' },
    { id: 'bireme', kind: 'naval' },
    { id: 'attack_ship', kind: 'naval' },
    { id: 'demolition_ship', kind: 'naval' },
    { id: 'small_transporter', kind: 'naval' },
    { id: 'trireme', kind: 'naval' },
    { id: 'colonize_ship', kind: 'naval' },
    { id: 'sea_monster', kind: 'naval' },
    { id: 'siren', kind: 'naval' },
    { id: 'militia', kind: 'land' },
  ];

  const UNIT_IDS = UNITS.map((u) => u.id);
  const UNIT_INDEX = new Map(UNIT_IDS.map((id, i) => [id, i]));

  /** Fixed god order. APPEND ONLY. Index 0 = no god. */
  const GODS = [null, 'zeus', 'poseidon', 'hera', 'athena', 'hades', 'artemis', 'aphrodite', 'ares'];

  /* ====================================================================================================
   * 3. ENCRYPTION
   *
   * Everything is encrypted on the player's own device, before it is sent. The server stores the
   * result; the key stays with the team members.
   *
   * - Method: AES-256-GCM, the browser's built-in implementation (crypto.subtle).
   * - Key: the "team key", 32 random bytes made in the browser of whoever created the team. Team mates
   *   get it through the invite link, in the part after the "#" (the part browsers keep to themselves).
   *   It is kept in the browser's / Tampermonkey's storage.
   * - Every message gets a new random 12-byte IV.
   * - A sealed message is text (base64url) holding:  [1 byte: format version] [12 bytes: IV] [encrypted data]
   * - What gets encrypted is JSON text, compressed with gzip first to keep it small.
   * - Each message also carries a label (AES-GCM "additional data") saying what it is, e.g. "troops of
   *   member X". Decrypting with a different label fails, so one member's data always stays that member's.
   *
   * The same code runs in the script and on the website.
   * ==================================================================================================== */

  /* ---------- constants ---------- */

  const FORMAT_VERSION = 1;
  const IV_BYTES = 12;
  const KEY_BYTES = 32; // 32 bytes = 256 bits
  const GCM_TAG_BYTES = 16;
  /** Refuse to unzip more than this, so a faulty message cannot fill the memory. */
  const MAX_PLAIN_BYTES = 4 * 1024 * 1024;

  /** Label for a team's encrypted name + world. */
  const TEAM_INFO_LABEL = 'tc1:meta';
  /** Label for one member's encrypted troops. */
  const troopsLabel = (memberId) => `tc1:blob:${memberId}`;

  const textToBytes = new TextEncoder();
  const bytesToText = new TextDecoder();

  /* ---------- bytes <-> text (base64url: letters, digits, - and _) ---------- */

  /** Bytes -> base64url text (the browser's btoa, then the three characters that are not URL-safe swapped). */
  function bytesToBase64Url(bytes) {
    // btoa() needs a "binary string": one character per byte. Done in pieces of 32 KB so huge inputs do not fail.
    const PIECE = 0x8000;
    let binary = '';
    for (let start = 0; start < bytes.length; start += PIECE) {
      binary += String.fromCharCode(...bytes.subarray(start, start + PIECE));
    }

    return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  /** Base64url text -> bytes (the reverse of bytesToBase64Url). */
  function base64UrlToBytes(text) {
    if (!/^[A-Za-z0-9_-]*$/.test(text)) {
      throw new Error('not base64url');
    }

    const binary = atob(text.replace(/-/g, '+').replace(/_/g, '/'));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  }

  /** Turn the team key text into a key object the browser can encrypt with. */
  async function importTeamKey(keyText) {
    const raw = base64UrlToBytes(keyText);
    if (raw.length !== KEY_BYTES) throw new Error('team key must be 32 bytes');
    return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
  }

  /* ---------- gzip (the browser's built-in CompressionStream) ---------- */

  async function throughStream(bytes, stream) {
    const writer = stream.writable.getWriter();
    void writer.write(bytes).catch(() => {});
    void writer.close().catch(() => {});
    const reader = stream.readable.getReader();
    const chunks = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > MAX_PLAIN_BYTES) {
        await reader.cancel();
        throw new Error('data too large');
      }
      chunks.push(value);
    }
    const out = new Uint8Array(total);
    let at = 0;
    for (const chunk of chunks) {
      out.set(chunk, at);
      at += chunk.length;
    }
    return out;
  }

  const gzip = (bytes) => throughStream(bytes, new CompressionStream('gzip'));
  const gunzip = (bytes) => throughStream(bytes, new DecompressionStream('gzip'));

  /* ---------- encrypt and decrypt ---------- */

  /** Encrypt any JSON value with the team key. Returns base64url text; this text is what gets uploaded. */
  async function encrypt(key, value, label) {
    // 1. the value as JSON text, made smaller with gzip
    const plain = await gzip(textToBytes.encode(JSON.stringify(value)));
    // 2. a new random IV for this message
    const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
    // 3. AES-256-GCM, with the label as additional data
    const encrypted = new Uint8Array(
      await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv: iv, additionalData: textToBytes.encode(label) },
        key,
        plain,
      ),
    );
    // 4. [version][IV][encrypted data] as one piece of text
    const message = new Uint8Array(1 + IV_BYTES + encrypted.length);
    message[0] = FORMAT_VERSION;
    message.set(iv, 1);
    message.set(encrypted, 1 + IV_BYTES);
    return bytesToBase64Url(message);
  }

  /** Decrypt a value made by encrypt(). Throws on a wrong key, a wrong label, or any changed byte. */
  async function decrypt(key, encryptedText, label) {
    // 1. split the text back into [version][IV][encrypted data]
    const bytes = base64UrlToBytes(encryptedText);
    if (bytes.length < 1 + IV_BYTES + GCM_TAG_BYTES) throw new Error('encrypted text too short');
    if (bytes[0] !== FORMAT_VERSION) throw new Error(`unknown format version ${bytes[0]}`);
    const iv = bytes.subarray(1, 1 + IV_BYTES);
    const encrypted = bytes.subarray(1 + IV_BYTES);
    // 2. AES-256-GCM decrypt; this also checks that nothing was changed
    const plain = new Uint8Array(
      await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: iv, additionalData: textToBytes.encode(label) },
        key,
        encrypted,
      ),
    );
    // 3. unzip and read the JSON
    return JSON.parse(bytesToText.decode(await gunzip(plain)));
  }

  /* ====================================================================================================
   * 4. TALKING TO THE TROOPCOUNTER SERVER
   *
   * The three calls this script makes, all to the Troopcounter server (API_URL):
   *   GET  /teams/<team>             the team's encrypted name + world, and the member list
   *   PUT  /teams/<team>/blob        upload my own encrypted troops
   *   GET  /teams/<team>/blobs       download the team's encrypted troops that changed
   * ==================================================================================================== */

  /** An API call that failed. `code` is the server's ErrorCode, or 'network' when no answer came back. */
  class ApiFail extends Error {
    code;
    status;

    constructor(code, status, message) {
      super(message);
      this.name = 'ApiFail';
      this.code = code;
      this.status = status;
    }
  }

  /** The real transport: Tampermonkey's cross-origin request. */
  const gmTransport = (request) =>
    new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        method: request.method,
        url: request.url,
        headers: request.headers,
        data: request.body,
        timeout: 30_000,
        onload: (response) => resolve({ status: response.status, text: response.responseText }),
        onerror: () => reject(new ApiFail('network', 0, 'network error')),
        ontimeout: () => reject(new ApiFail('network', 0, 'timeout')),
        onabort: () => reject(new ApiFail('network', 0, 'aborted')),
      });
    });

  /** The error code to use when the server's answer does not say one. */
  const ERROR_CODE_BY_STATUS = {
    400: 'bad_request',
    401: 'unauthorized',
    403: 'forbidden',
    404: 'not_found',
    409: 'team_full',
    413: 'too_large',
    429: 'rate_limited',
  };

  /** `transport` does the actual request (gmTransport in the game; a stand-in in the tests). */
  function createClient(apiUrl, transport) {
    const baseUrl = apiUrl.replace(/\/$/, '');

    /** One request to the server. Returns the answer as an object, or throws an ApiFail. */
    async function request(method, path, membership, body) {
      const headers = {
        Authorization: authHeader(membership),
        Accept: 'application/json',
      };
      if (body !== undefined) {
        headers['Content-Type'] = 'application/json';
      }

      const response = await transport({
        method,
        url: baseUrl + path,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      });

      let answer = null;
      try {
        if (response.text) answer = JSON.parse(response.text);
      } catch {
        // not JSON: handled below
      }

      const succeeded = response.status >= 200 && response.status < 300;
      if (succeeded) {
        if (answer === null) throw new ApiFail('internal', response.status, 'empty answer');
        return answer;
      }

      const error = answer;
      const code = error?.error ?? ERROR_CODE_BY_STATUS[response.status] ?? 'internal';
      const message = error?.message ?? `HTTP ${response.status}`;
      throw new ApiFail(code, response.status, message);
    }

    const teamPath = (membership) => `/teams/${encodeURIComponent(membership.teamId)}`;

    return {
      getTeam(membership) {
        return request('GET', teamPath(membership), membership);
      },

      putBlob(membership, encryptedTroops) {
        return request('PUT', `${teamPath(membership)}/blob`, membership, { data: encryptedTroops });
      },

      getBlobs(membership, sinceVersion) {
        const since = Math.max(0, Math.floor(sinceVersion));
        return request('GET', `${teamPath(membership)}/blobs?since=${since}`, membership);
      },
    };
  }

  /* ---------- client-side conventions (not seen by the server) ---------- */

  /** Every call to the server carries this header: the member's id and secret token. It is how the server knows who uploads. */
  const authHeader = (m) => `Bearer ${m.memberId}.${m.token}`;

  /* ====================================================================================================
   * 5. WHAT THE SCRIPT REMEMBERS
   *
   * Kept in Tampermonkey's own storage (GM_getValue / GM_setValue):
   * the teams you joined (with their key), the last downloaded encrypted data, and the window's settings.
   * ==================================================================================================== */

  /** Where the script keeps its copy of the list (Tampermonkey storage). */
  const GM_MEMBERSHIPS_KEY = 'memberships';

  /** Tampermonkey's storage functions, under shorter names. */
  const gmKV = {
    get: (key, defaultValue) => GM_getValue(key, defaultValue),
    set: (key, value) => GM_setValue(key, value),
    del: (key) => GM_deleteValue(key),
    watch: (key, onChange) => {
      GM_addValueChangeListener(key, () => onChange());
    },
  };

  const DEFAULT_PREFS = {
    lang: null,
    teamId: null,
    open: false,
    windowBox: null,
    mode: 'own',
    townMode: 'home',
    kinds: ['land', 'naval', 'myth'],
  };

  /** A team entry is only used when all four parts are there. */
  function isMembership(value) {
    const membership = value;
    if (!membership) return false;

    const parts = [membership.teamId, membership.memberId, membership.token, membership.key];
    return parts.every((part) => typeof part === 'string' && part.length > 0);
  }

  /** One method per thing that is stored. */
  class Store {
    kv;

    constructor(kv) {
      this.kv = kv;
    }

    /* ---------- the teams you joined ---------- */

    /** Read-only on the game side: the website bridge (section 7) is the only writer. */
    memberships() {
      const stored = this.kv.get(GM_MEMBERSHIPS_KEY, []);
      if (!Array.isArray(stored)) return [];
      return stored.filter(isMembership);
    }

    watchMemberships(onChange) {
      this.kv.watch(GM_MEMBERSHIPS_KEY, onChange);
    }

    /* ---------- team name and world ---------- */

    meta(teamId) {
      const stored = this.kv.get(`meta:${teamId}`, null);
      if (stored && typeof stored.name === 'string' && typeof stored.world === 'string') return stored;
      return null;
    }

    setMeta(teamId, meta) {
      this.kv.set(`meta:${teamId}`, meta);
    }

    /* ---------- downloaded encrypted troops ---------- */

    blobs(teamId) {
      const stored = this.kv.get(`blobs:${teamId}`, null);
      if (stored && typeof stored.version === 'number' && stored.entries) {
        return { version: stored.version, memberIds: stored.memberIds ?? [], entries: stored.entries };
      }
      return { version: 0, memberIds: [], entries: {} };
    }

    setBlobs(teamId, cache) {
      this.kv.set(`blobs:${teamId}`, cache);
    }

    /* ---------- remembered problems ---------- */

    problems(teamId) {
      return this.kv.get(`flags:${teamId}`, {});
    }

    /** True when the server said this membership is no longer valid (removed from the team). */
    isDead(membership) {
      return this.problems(membership.teamId).deadToken === membership.token;
    }

    /** True when this team key could not decrypt the team's data. */
    isWrongKey(membership) {
      return this.problems(membership.teamId).wrongKey === membership.key;
    }

    markDead(membership) {
      const problems = { ...this.problems(membership.teamId), deadToken: membership.token };
      this.kv.set(`flags:${membership.teamId}`, problems);
    }

    markWrongKey(membership) {
      const problems = { ...this.problems(membership.teamId), wrongKey: membership.key };
      this.kv.set(`flags:${membership.teamId}`, problems);
    }

    /* ---------- the window's settings ---------- */

    prefs() {
      const stored = this.kv.get('prefs', {});
      return { ...DEFAULT_PREFS, ...stored };
    }

    setPrefs(changes) {
      this.kv.set('prefs', { ...this.prefs(), ...changes });
    }
  }

  /* ====================================================================================================
   * 6. WHEN DATA IS SENT AND FETCHED
   *
   * Every request is the result of a click:
   *   Upload:   when you press "Update my troops now".
   *   Download: when you open the window, pick a team or press "Refresh", and only what changed since last time.
   * Uploading is: read the game -> make it compact -> encrypt -> send.
   * ==================================================================================================== */

  /** Marks a cached blob that could not be decrypted. */
  const UNREADABLE = 'unreadable';

  class Sync {
    deps;
    store;
    client;
    now;

    /** team key text -> the browser's key object (importing it once is enough) */
    teamKeys = new Map();
    /** "team:member:version" -> that member's decrypted troops (each blob is decrypted only once) */
    decrypted = new Map();
    /** teams whose last request did not reach the server */
    offlineTeams = new Set();
    /** functions to call when something changed (the window redraws) */
    changeListeners = new Set();
    /** the upload that is running now, so a second click does not start a second upload */
    runningUpload = null;

    constructor(deps) {
      this.deps = deps;
      this.store = deps.store;
      this.client = deps.client;
      this.now = deps.now ?? Date.now;
    }

    /* ---------- small helpers ---------- */

    /** Call `listener` whenever something changed. Returns a function that stops it. */
    onChange(listener) {
      this.changeListeners.add(listener);
      return () => this.changeListeners.delete(listener);
    }

    notifyChange() {
      for (const listener of this.changeListeners) {
        try {
          listener();
        } catch {
          // a broken listener must not stop the sync
        }
      }
    }

    teamKey(membership) {
      let key = this.teamKeys.get(membership.key);
      if (!key) {
        key = importTeamKey(membership.key);
        this.teamKeys.set(membership.key, key);
      }
      return key;
    }

    findMembership(teamId) {
      return this.store.memberships().find((membership) => membership.teamId === teamId);
    }

    /** False when we already know this team cannot be used (removed from it, or wrong key). */
    canUse(membership) {
      return !this.store.isDead(membership) && !this.store.isWrongKey(membership);
    }

    /** A request failed: a 401 means we were removed from the team; anything else counts as offline. */
    handleFailure(membership, error) {
      if (error instanceof ApiFail && error.code === 'unauthorized') {
        this.store.markDead(membership);
      } else {
        this.offlineTeams.add(membership.teamId);
      }
      this.notifyChange();
    }

    /* ---------- team name and world ---------- */

    /**
     * The team's decrypted name and world. Taken from what was saved, unless `reload` is true or nothing
     * was saved yet. null when it cannot be had (removed, wrong key, or the server cannot be reached).
     */
    async loadTeamInfo(membership, reload = false) {
      if (!this.canUse(membership)) return null;

      const saved = this.store.meta(membership.teamId);
      if (saved && !reload) return saved;

      let team;
      try {
        team = await this.client.getTeam(membership);
        this.offlineTeams.delete(membership.teamId);
      } catch (error) {
        this.handleFailure(membership, error);
        return saved;
      }

      try {
        const info = await decrypt(await this.teamKey(membership), team.meta, TEAM_INFO_LABEL);
        if (typeof info?.name !== 'string' || typeof info?.world !== 'string') {
          throw new Error('bad team info');
        }
        this.store.setMeta(membership.teamId, { name: info.name, world: info.world });
        this.notifyChange();
        return this.store.meta(membership.teamId);
      } catch {
        this.store.markWrongKey(membership);
        this.notifyChange();
        return null;
      }
    }

    /** Load the name and world of every team (so the window knows which teams belong to this world). */
    async loadAllTeamInfo() {
      const memberships = this.store.memberships();
      await Promise.all(memberships.map((membership) => this.loadTeamInfo(membership).catch(() => null)));
      this.notifyChange();
    }

    /* ---------- upload ---------- */

    /** "Update my troops now" was clicked: read the game and upload to every team of this world. */
    uploadMyTroops() {
      if (!this.runningUpload) {
        this.runningUpload = this.upload().finally(() => {
          this.runningUpload = null;
        });
      }
      return this.runningUpload;
    }

    async upload() {
      const myData = this.deps.collect();
      if (!myData) return { ok: false, reason: 'not_ready', uploaded: 0 };

      let teamsOfThisWorld = 0;
      let uploaded = 0;
      let failures = 0;

      for (const membership of this.store.memberships()) {
        if (!this.canUse(membership)) continue;

        const info = await this.loadTeamInfo(membership);
        if (!info || info.world !== this.deps.world) continue;
        teamsOfThisWorld++;

        try {
          const encrypted = await encrypt(
            await this.teamKey(membership),
            toCompact(myData),
            troopsLabel(membership.memberId),
          );
          await this.client.putBlob(membership, encrypted);
          this.offlineTeams.delete(membership.teamId);
          uploaded++;
        } catch (error) {
          failures++;
          this.handleFailure(membership, error);
        }
      }

      this.notifyChange();

      if (teamsOfThisWorld === 0) return { ok: false, reason: 'no_team', uploaded };
      if (failures > 0) return { ok: false, reason: 'failed', uploaded };
      return { ok: true, uploaded };
    }

    /** The list of teams changed (joined or left on the website): redraw. */
    teamListChanged() {
      this.notifyChange();
    }

    /* ---------- download ---------- */

    /**
     * Download what changed for one team since the last download, and decrypt it.
     * `reloadTeamInfo` (the Refresh button) also downloads the team name and world again.
     */
    async downloadTeam(teamId, reloadTeamInfo = false) {
      if (!teamId) return;
      const membership = this.findMembership(teamId);
      if (!membership) return;

      // show what we already have first
      await this.decryptSaved(membership);
      this.notifyChange();

      if (!this.canUse(membership)) return;
      const info = await this.loadTeamInfo(membership, reloadTeamInfo);
      if (!info || !this.canUse(membership)) return;

      try {
        const saved = this.store.blobs(teamId);
        const answer = await this.client.getBlobs(membership, saved.version);
        this.offlineTeams.delete(teamId);

        // keep the saved data of members who are still in the team, then add what changed
        const stillInTeam = new Set(answer.memberIds);
        const entries = {};
        for (const [memberId, entry] of Object.entries(saved.entries)) {
          if (stillInTeam.has(memberId)) entries[memberId] = entry;
        }
        for (const entry of answer.blobs) {
          if (stillInTeam.has(entry.memberId)) entries[entry.memberId] = entry;
        }

        this.store.setBlobs(teamId, { version: answer.version, memberIds: [...answer.memberIds], entries });
        await this.decryptSaved(membership);
      } catch (error) {
        this.handleFailure(membership, error);
      }

      this.notifyChange();
    }

    /** Decrypt every saved blob of one team that was not decrypted yet. */
    async decryptSaved(membership) {
      const saved = this.store.blobs(membership.teamId);

      let key;
      try {
        key = await this.teamKey(membership);
      } catch {
        return;
      }

      for (const entry of Object.values(saved.entries)) {
        const id = `${membership.teamId}:${entry.memberId}:${entry.version}`;
        if (this.decrypted.has(id)) continue;

        try {
          const compact = await decrypt(key, entry.data, troopsLabel(entry.memberId));
          this.decrypted.set(id, fromCompact(compact));
        } catch {
          this.decrypted.set(id, UNREADABLE);
        }
      }
    }

    /** Decrypt the saved data of every team. */
    async decryptAllSaved() {
      const memberships = this.store.memberships();
      await Promise.all(memberships.map((membership) => this.decryptSaved(membership).catch(() => {})));
    }

    /* ---------- what the window shows ---------- */

    teamView(membership) {
      const info = this.store.meta(membership.teamId);
      const saved = this.store.blobs(membership.teamId);

      const members = saved.memberIds.map((memberId) => {
        const entry = saved.entries[memberId];
        const row = {
          memberId,
          isYou: memberId === membership.memberId,
          updatedAt: entry?.updatedAt ?? null,
          state: 'none',
        };

        if (entry) {
          const result = this.decrypted.get(`${membership.teamId}:${memberId}:${entry.version}`);
          if (result === UNREADABLE) {
            row.state = 'unreadable';
          } else if (result) {
            row.state = 'data';
            row.data = result;
          }
        }

        return row;
      });

      let status = 'ready';
      const nothingDownloaded = !info || (saved.version === 0 && saved.memberIds.length === 0);
      if (this.store.isDead(membership)) {
        status = 'dead';
      } else if (this.store.isWrongKey(membership)) {
        status = 'wrong_key';
      } else if (nothingDownloaded) {
        status = this.offlineTeams.has(membership.teamId) ? 'offline' : 'loading';
      }

      return {
        teamId: membership.teamId,
        name: info?.name ?? null,
        world: info?.world ?? null,
        status,
        members,
      };
    }

    /** The teams to show in this game: all except those known to be of another world. */
    teamsOfThisWorld() {
      return this.store
        .memberships()
        .map((membership) => this.teamView(membership))
        .filter((team) => team.world === null || team.world === this.deps.world);
    }

    /**
     * A teammate's town by player name + town name (what the game's map tooltip shows), from the data
     * already held. Your own towns are skipped. When several teams have it, the newest upload wins.
     */
    findTeammateTown(playerName, townName) {
      let newest = null;

      for (const team of this.teamsOfThisWorld()) {
        for (const row of team.members) {
          if (row.isYou || !row.data || row.data.name !== playerName) continue;

          const matches = row.data.towns.filter((town) => town.name === townName);
          if (matches.length !== 1) continue; // two towns with the same name: do not guess

          const isNewer = !newest || (row.updatedAt ?? 0) > (newest.updatedAt ?? 0);
          if (isNewer) newest = { town: matches[0], updatedAt: row.updatedAt };
        }
      }

      return newest;
    }
  }

  /* ====================================================================================================
   * 7. THE LINK WITH THE WEBSITE
   *
   * Why the script also runs on the Troopcounter website: that is how the game learns which team you
   * joined, without typing a code. On the website the script copies the list of your teams (team id,
   * member id, token, team key) from the site's localStorage into Tampermonkey storage, where the game
   * tab reads it. If the browser lost the site's list, the copy is put back.
   * ==================================================================================================== */

  /*
   * How the website and the script share the list of teams (Membership[]):
   * the website keeps it in its localStorage and is the source of truth. The script, which also runs on
   * the website, copies it into Tampermonkey storage so the game tab has it. If the website's entry is
   * ABSENT (not just "[]") while the script still has teams, the script puts them back (this restores a
   * cleared browser). The script announces itself with document.documentElement.dataset.tcScript = <version>.
   */
  /** Where the website keeps the list of your teams (its own localStorage). */
  const MEMBERSHIPS_KEY = 'tc.memberships';
  /** The website fires this event on `window` when that list changed. */
  const MEMBERSHIPS_EVENT = 'tc:memberships';

  /** The website's saved team list, or null when it is not a valid list. */
  function readTeamList(json) {
    try {
      const list = JSON.parse(json);
      if (!Array.isArray(list)) return null;
      return list.filter(isMembership);
    } catch {
      return null;
    }
  }

  /** Copy the team list once. The website is the source of truth, except when its list is missing. */
  function copyTeamList(env) {
    const websiteJson = env.ls.getItem(MEMBERSHIPS_KEY);

    // The website has no list at all (e.g. the browser data was cleared): give it back our copy.
    if (websiteJson === null) {
      const ourCopy = env.gm.get(GM_MEMBERSHIPS_KEY, []);
      const teams = Array.isArray(ourCopy) ? ourCopy.filter(isMembership) : [];
      if (teams.length > 0) {
        env.ls.setItem(MEMBERSHIPS_KEY, JSON.stringify(teams));
        env.win.dispatchEvent(new Event(MEMBERSHIPS_EVENT));
      }
      return;
    }

    // Normal case: copy the website's list to Tampermonkey storage (only when it is different).
    const websiteList = readTeamList(websiteJson);
    if (!websiteList) return;

    const ourCopy = env.gm.get(GM_MEMBERSHIPS_KEY, null);
    if (JSON.stringify(ourCopy) !== JSON.stringify(websiteList)) {
      env.gm.set(GM_MEMBERSHIPS_KEY, websiteList);
    }
  }

  /** Copy now, and again whenever the website says the list changed. */
  function startBridge(env) {
    // lets the website see that the script is installed (and which version)
    env.doc.documentElement.dataset.tcScript = env.version;

    copyTeamList(env);

    env.win.addEventListener(MEMBERSHIPS_EVENT, () => copyTeamList(env));
    env.win.addEventListener('storage', (event) => {
      const listChanged = event.key === MEMBERSHIPS_KEY;
      const storageCleared = event.key === null || event.key === undefined;
      if (listChanged || storageCleared) copyTeamList(env);
    });
  }

  /* ====================================================================================================
   * 8. THE WINDOW IN THE GAME
   *
   * A "Troopcounter" item in the game's left menu and a window with the team's troops.
   * The menu item is built like the game's own items (Messages, Reports, ...) so it looks the same; clicking it
   * opens or closes the window.
   * The window can be moved by dragging its title bar and resized from its bottom-right corner; it remembers
   * where you left it. It lives in a Shadow DOM, so its styles stay separate from the game's.
   *
   * The window's CSS, inside the Shadow DOM.
   * Light colours, the same as the Troopcounter website.
   * ==================================================================================================== */

  /**
   * Make one HTML element, e.g.  element('button', { class: 'btn', onclick: save }, 'Save').
   * Attributes starting with "on" become event listeners; null, undefined and false are left out.
   */
  function element(tag, attributes = {}, ...children) {
    const result = document.createElement(tag);

    for (const [name, value] of Object.entries(attributes)) {
      if (value === undefined || value === null || value === false) continue;

      if (name.startsWith('on') && typeof value === 'function') {
        result.addEventListener(name.slice(2), value);
      } else if (name === 'class') {
        result.className = String(value);
      } else if (value === true) {
        result.setAttribute(name, '');
      } else {
        result.setAttribute(name, String(value));
      }
    }

    for (const child of children) {
      if (child) result.append(child);
    }

    return result;
  }

  /** Land units first, then naval, then mythical; inside a kind, the order of the UNITS list. */
  const KIND_ORDER = { land: 0, naval: 1, myth: 2 };
  const KIND_OF_UNIT = new Map(UNITS.map((unit) => [unit.id, unit.kind]));
  const POSITION_OF_UNIT = new Map(UNITS.map((unit, position) => [unit.id, position]));
  const kindOf = (unitId) => KIND_OF_UNIT.get(unitId) ?? 'land';

  const HOUR = 3_600_000;
  const NUMBER_LOCALE = { en: 'en-US', nl: 'nl-NL', el: 'el-GR', it: 'it-IT' };

  /** The window's size and place when it is opened for the first time. */
  const DEFAULT_BOX = { left: 170, top: 60, width: 760, height: 440 };
  const MIN_WIDTH = 420;
  const MIN_HEIGHT = 220;

  function mountUi(deps) {
    const { sync, store, world, siteUrl, imgBase } = deps;
    const now = deps.now ?? Date.now;
    const savedPrefs = store.prefs();

    /** Everything the window is showing right now. */
    const state = {
      open: false, // closed when the game loads
      lang: isLang(savedPrefs.lang) ? savedPrefs.lang : deps.defaultLang,
      teamId: savedPrefs.teamId,
      page: 'players',
      /** the player whose towns are shown (page 'towns') */
      memberId: null,
      mode: savedPrefs.mode,
      townMode: savedPrefs.townMode,
      kinds: new Set(savedPrefs.kinds),
      search: '',
      sort: {
        players: { column: 'name', direction: 1 },
        towns: { column: 'name', direction: 1 },
      },
      message: '',
      busy: false,
    };

    const text = (key, params) => translate(state.lang, key, params);

    /** 1234 -> "1,234" (or "1.234" in Dutch); 0 -> empty, so empty cells stay empty. */
    const formatNumber = (value) => {
      if (value <= 0) return '';
      return Math.round(value).toLocaleString(NUMBER_LOCALE[state.lang]);
    };

    /* ---------- the window ---------- */

    const hostElement = element('div', { id: 'tc-root' });
    const shadow = hostElement.attachShadow({ mode: 'open' });
    shadow.append(element('style', {}, CSS));

    const windowElement = element('div', { class: 'window' });
    shadow.append(windowElement);
    (deps.host ?? document.body).append(hostElement);

    const searchInput = element('input', { class: 'search', type: 'search' });
    searchInput.addEventListener('input', () => {
      state.search = searchInput.value;
      renderTable();
    });

    let tableArea = element('div', { class: 'scroll' });
    let messageTimer = null;

    /* ---------- the item in the game's menu ---------- */

    // The game's left menu is a <ul> of <li class="main_menu_item"> (Messages, Reports, Alliance, ...).
    // One more <li> is added there, just above the last item, with a crossed-swords icon and the name.
    const menuItem = buildMenuItem();

    function buildMenuItem() {
      const SVG = 'http://www.w3.org/2000/svg';
      const icon = document.createElementNS(SVG, 'svg');
      icon.setAttribute('viewBox', '0 0 24 24');
      icon.setAttribute('aria-hidden', 'true');
      icon.setAttribute('style', 'width: 18px; height: 18px; color: #E2A65A;');

      // two crossed swords, drawn as six lines: [x1, y1, x2, y2]
      const lines = [
        [4, 4, 15, 15],
        [12, 18, 18, 12],
        [15, 15, 20, 20],
        [20, 4, 9, 15],
        [6, 12, 12, 18],
        [9, 15, 4, 20],
      ];
      for (const [x1, y1, x2, y2] of lines) {
        const line = document.createElementNS(SVG, 'line');
        line.setAttribute('x1', String(x1));
        line.setAttribute('y1', String(y1));
        line.setAttribute('x2', String(x2));
        line.setAttribute('y2', String(y2));
        line.setAttribute('stroke', 'currentColor');
        line.setAttribute('stroke-width', '2.4');
        line.setAttribute('stroke-linecap', 'round');
        icon.append(line);
      }

      // the same structure as the game's own menu items, so the game's styles apply
      const item = element(
        'li',
        { class: 'main_menu_item tc-menu', 'data-option-id': 'troopcounter', title: text('menu.title') },
        element(
          'span',
          { class: 'content_wrapper' },
          element(
            'span',
            { class: 'button_wrapper' },
            element(
              'div',
              { class: 'button' },
              element('div', { style: 'left: 20px; margin-top: 6px;' }, icon),
            ),
          ),
          element('span', { class: 'name_wrapper' }, element('span', { class: 'name' }, text('panel.title'))),
        ),
      );

      item.addEventListener('click', () => setOpen(!state.open));
      return item;
    }

    /** Put the item in the game's menu. Returns false when the menu is not there (yet). */
    function addMenuItem() {
      // closest('ul'): another script (DIO) wraps its own item in a <div> inside the same list
      const menu = document.querySelector('li.main_menu_item:not(.tc-menu)')?.closest('ul');
      if (!menu) return false;

      const lastItem = Array.from(menu.children).find((child) => child.classList.contains('last'));
      menu.insertBefore(menuItem, lastItem ?? null);
      return true;
    }

    // The game draws its menu a moment after it has loaded. If it is not there yet, watch the page until
    // it appears, add the item once, and stop watching. (If the game later redraws its menu, reload.)
    if (!addMenuItem()) {
      const menuWatcher = new MutationObserver(() => {
        if (addMenuItem()) menuWatcher.disconnect();
      });
      menuWatcher.observe(document.body, { childList: true, subtree: true });
    }

    /* ---------- moving and resizing ---------- */

    /** Put the window at `box`, kept inside the screen. */
    function placeWindow(box) {
      const width = Math.max(MIN_WIDTH, Math.min(box.width, window.innerWidth - 16));
      const height = Math.max(MIN_HEIGHT, Math.min(box.height, window.innerHeight - 16));
      const left = Math.max(0, Math.min(box.left, window.innerWidth - width));
      const top = Math.max(0, Math.min(box.top, window.innerHeight - height));

      windowElement.style.left = `${left}px`;
      windowElement.style.top = `${top}px`;
      windowElement.style.width = `${width}px`;
      windowElement.style.height = `${height}px`;
    }

    function currentBox() {
      const rect = windowElement.getBoundingClientRect();
      return {
        left: Math.round(rect.left),
        top: Math.round(rect.top),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
      };
    }

    /** Save the window's place and size (only when they changed). */
    function rememberBox() {
      if (!state.open) return;

      const box = currentBox();
      const saved = store.prefs().windowBox;
      const changed =
        !saved ||
        saved.left !== box.left ||
        saved.top !== box.top ||
        saved.width !== box.width ||
        saved.height !== box.height;
      if (changed) store.setPrefs({ windowBox: box });
    }

    placeWindow(savedPrefs.windowBox ?? DEFAULT_BOX);

    // Drag the title bar to move the window (not when the drag starts on a button, link or list).
    let drag = null;

    windowElement.addEventListener('pointerdown', (event) => {
      const target = event.target;
      const onTitleBar = !!target.closest('.head');
      const onControl = !!target.closest('button, a, select, input');
      if (!onTitleBar || onControl) return;

      const box = currentBox();
      drag = { startX: event.clientX, startY: event.clientY, startLeft: box.left, startTop: box.top };
      windowElement.setPointerCapture(event.pointerId);
      event.preventDefault();
    });

    windowElement.addEventListener('pointermove', (event) => {
      if (!drag) return;
      const box = currentBox();
      placeWindow({
        ...box,
        left: drag.startLeft + (event.clientX - drag.startX),
        top: drag.startTop + (event.clientY - drag.startY),
      });
    });

    // The end of a move, or of a resize with the corner: remember where the window is now.
    windowElement.addEventListener('pointerup', (event) => {
      if (drag) {
        drag = null;
        windowElement.releasePointerCapture(event.pointerId);
      }
      rememberBox();
    });

    /* ---------- opening and closing ---------- */

    function setOpen(open) {
      if (!open) rememberBox();
      state.open = open;
      store.setPrefs({ open });

      // opening the window downloads the team
      if (open) {
        placeWindow(store.prefs().windowBox ?? DEFAULT_BOX);
        void sync.loadAllTeamInfo().then(() => {
          const team = currentTeam();
          render();
          if (team) void sync.downloadTeam(team.teamId);
        });
      }

      render();
    }

    /* ---------- state helpers ---------- */

    function teams() {
      return sync.teamsOfThisWorld();
    }

    /** The team being shown: the one picked before, or else the first one. */
    function currentTeam() {
      const allTeams = teams();
      const team = allTeams.find((candidate) => candidate.teamId === state.teamId) ?? allTeams[0] ?? null;

      if (team && team.teamId !== state.teamId) {
        state.teamId = team.teamId;
        state.page = 'players';
      }
      return team;
    }

    function currentPlayer() {
      const member = currentTeam()?.members.find((row) => row.memberId === state.memberId);
      return member?.data;
    }

    /** Show a short message in the toolbar for 6 seconds. */
    function showMessage(message) {
      state.message = message;
      if (messageTimer) clearTimeout(messageTimer);
      messageTimer = setTimeout(() => {
        state.message = '';
        render();
      }, 6000);
    }

    function selectTeam(teamId) {
      state.teamId = teamId;
      state.page = 'players';
      state.memberId = null;
      store.setPrefs({ teamId });
      render();
      void sync.downloadTeam(teamId);
    }

    function showTowns(memberId) {
      state.memberId = memberId;
      state.page = memberId ? 'towns' : 'players';
      render();
    }

    /* ---------- drawing the window ---------- */

    function render() {
      windowElement.classList.toggle('hidden', !state.open);
      if (!state.open) return;

      // keep the typing focus and the scroll position when the window is redrawn
      const searchHadFocus = shadow.activeElement === searchInput;
      const previousScroll = {
        top: tableArea.scrollTop,
        left: tableArea.scrollLeft,
        page: tableArea.dataset.page,
      };

      const team = currentTeam();
      windowElement.replaceChildren(renderHeader(team));
      tableArea = element('div', { class: 'scroll' });

      if (!team) {
        windowElement.append(renderConnect());
        return;
      }
      if (team.status !== 'ready') {
        windowElement.append(renderStatus(team));
        return;
      }

      windowElement.append(renderToolbar(), tableArea);
      renderTable();

      if (previousScroll.page === tableArea.dataset.page) {
        tableArea.scrollTop = previousScroll.top;
        tableArea.scrollLeft = previousScroll.left;
      }
      if (searchHadFocus) {
        searchInput.focus();
        searchInput.setSelectionRange(searchInput.value.length, searchInput.value.length);
      }
    }

    /** The title bar: name, team picker, buttons, language, close. Dragging it moves the window. */
    function renderHeader(team) {
      const allTeams = teams();

      let teamPicker = null;
      if (allTeams.length > 1) {
        const options = allTeams.map((option) =>
          element(
            'option',
            { value: option.teamId, selected: option.teamId === team?.teamId },
            option.name ?? text('label.team'),
          ),
        );
        teamPicker = element(
          'select',
          {
            class: 'sel',
            'aria-label': text('label.team'),
            onchange: (event) => selectTeam(event.target.value),
          },
          ...options,
        );
      } else if (team?.name) {
        teamPicker = element('span', { class: 'team-name' }, team.name);
      }

      const languagePicker = element(
        'select',
        {
          class: 'sel',
          'aria-label': text('label.language'),
          onchange: (event) => {
            const picked = event.target.value;
            if (isLang(picked)) {
              state.lang = picked;
              store.setPrefs({ lang: picked });
              render();
            }
          },
        },
        ...LANGS.map((lang) =>
          element('option', { value: lang, selected: lang === state.lang }, LANG_NAMES[lang]),
        ),
      );

      const buttons = [];
      if (team && team.status === 'ready') {
        buttons.push(
          element(
            'button',
            {
              class: 'btn primary',
              type: 'button',
              disabled: state.busy,
              onclick: () => void updateMyTroops(),
            },
            text('btn.updateNow'),
          ),
        );
        buttons.push(
          element(
            'button',
            { class: 'btn', type: 'button', onclick: () => void sync.downloadTeam(team.teamId, true) },
            text('btn.refresh'),
          ),
        );
      }
      if (team) {
        buttons.push(
          element(
            'a',
            { class: 'btn link', href: teamPageUrl(team.teamId), target: '_blank', rel: 'noopener' },
            text('btn.openSite'),
          ),
        );
      }

      const closeButton = element(
        'button',
        {
          class: 'btn close',
          type: 'button',
          title: text('btn.close'),
          'aria-label': text('btn.close'),
          onclick: () => setOpen(false),
        },
        '✕',
      );

      return element(
        'div',
        { class: 'head' },
        element(
          'div',
          { class: 'title' },
          element('span', { class: 'title-text' }, text('panel.title')),
          teamPicker,
        ),
        element('div', { class: 'actions' }, ...buttons, languagePicker, closeButton),
      );
    }

    function teamPageUrl(teamId) {
      return `${siteUrl}/t/${encodeURIComponent(teamId)}`;
    }

    /** "Update my troops now": read the game, upload, then download the team again to show the result. */
    async function updateMyTroops() {
      if (state.busy) return;
      state.busy = true;
      render();

      let resultKey = 'update.failed';
      try {
        const result = await deps.updateNow();
        if (result.ok) {
          resultKey = 'update.done';
          await sync.downloadTeam(state.teamId);
        } else if (result.reason === 'not_ready') {
          resultKey = 'update.notReady';
        } else if (result.reason === 'no_team') {
          resultKey = 'update.noTeam';
        }
      } catch {
        resultKey = 'update.failed';
      }

      state.busy = false;
      showMessage(text(resultKey));
      render();
    }

    /** No team for this world yet: explain how to join one on the website. */
    function renderConnect() {
      const openWebsite = () => {
        window.open(`${siteUrl}/?from=game&world=${encodeURIComponent(world)}`, '_blank', 'noopener');
      };

      return element(
        'div',
        { class: 'center' },
        element(
          'div',
          { class: 'card' },
          element('h2', {}, text('connect.title')),
          element('p', {}, text('connect.text')),
          element(
            'button',
            { class: 'btn primary big', type: 'button', onclick: openWebsite },
            text('btn.connect'),
          ),
        ),
      );
    }

    /** The team cannot be shown (yet): say why, with the button that helps. */
    function renderStatus(team) {
      const STATUS_TEXT = {
        wrong_key: 'status.wrongKey',
        dead: 'status.dead',
        offline: 'status.offline',
        loading: 'status.loading',
      };

      let button;
      if (team.status === 'wrong_key' || team.status === 'dead') {
        // only the website can fix these (open the invite link again, or join again)
        button = element(
          'a',
          { class: 'btn primary big', href: teamPageUrl(team.teamId), target: '_blank', rel: 'noopener' },
          text('btn.openSite'),
        );
      } else {
        button = element(
          'button',
          {
            class: 'btn primary big',
            type: 'button',
            onclick: () => void sync.downloadTeam(team.teamId, true),
          },
          text('btn.refresh'),
        );
      }

      return element(
        'div',
        { class: 'center' },
        element(
          'div',
          { class: 'card' },
          element('p', {}, text(STATUS_TEXT[team.status] ?? 'status.loading')),
          button,
        ),
      );
    }

    /** The row under the title bar: what to count, which kinds of units, search, and the last message. */
    function renderToolbar() {
      const parts = [];

      if (state.page === 'towns') {
        parts.push(
          element(
            'button',
            { class: 'btn', type: 'button', onclick: () => showTowns(null) },
            '← ' + text('btn.back'),
          ),
        );
        parts.push(element('strong', { class: 'who' }, currentPlayer()?.name ?? ''));
        parts.push(
          choiceGroup(['home', 'away', 'support'], state.townMode, (townMode) => {
            state.townMode = townMode;
            store.setPrefs({ townMode });
            render();
          }),
        );
      } else {
        parts.push(
          choiceGroup(['own', 'home', 'away'], state.mode, (mode) => {
            state.mode = mode;
            store.setPrefs({ mode });
            render();
          }),
        );
      }

      parts.push(renderKindFilters());

      if (state.page === 'players') {
        searchInput.placeholder = text('search.placeholder');
        searchInput.setAttribute('aria-label', text('search.placeholder'));
        parts.push(searchInput);
      }

      parts.push(element('span', { class: 'msg', role: 'status' }, state.message));
      return element('div', { class: 'toolbar' }, ...parts);
    }

    /** Land / Naval / Mythical on-off buttons: which kinds of units get a column. */
    function renderKindFilters() {
      const kinds = ['land', 'naval', 'myth'];

      const buttons = kinds.map((kind) => {
        const isOn = state.kinds.has(kind);
        const toggle = () => {
          if (isOn) {
            state.kinds.delete(kind);
          } else {
            state.kinds.add(kind);
          }
          store.setPrefs({ kinds: [...state.kinds] });
          render();
        };
        return element(
          'button',
          { class: isOn ? 'chip on' : 'chip', type: 'button', 'aria-pressed': isOn, onclick: toggle },
          text(`kind.${kind}`),
        );
      });

      return element('span', { class: 'chips' }, ...buttons);
    }

    /** A row of buttons of which exactly one is selected (e.g. All own troops / At home / Away). */
    function choiceGroup(choices, selected, onPick) {
      const buttons = choices.map((choice) =>
        element(
          'button',
          {
            class: choice === selected ? 'segbtn on' : 'segbtn',
            type: 'button',
            onclick: () => onPick(choice),
          },
          text(`mode.${choice}`),
        ),
      );
      return element('span', { class: 'seg' }, ...buttons);
    }

    /* ---------- table pieces ---------- */

    /** A unit's picture; its short name when the picture cannot load. */
    function unitIcon(unitId) {
      const name = unitName(state.lang, unitId);
      const wrapper = element('span', { class: 'uicon', title: name });
      const img = element('img', {
        src: `${imgBase}/${unitId}.jpg`,
        alt: name,
        width: 28,
        height: 28,
        loading: 'lazy',
        draggable: 'false',
      });

      img.addEventListener('error', () => {
        wrapper.replaceChildren(name.slice(0, 3));
        wrapper.classList.add('lbl');
      });

      wrapper.append(img);
      return wrapper;
    }

    /** A god's picture; its short name when the picture cannot load. */
    function godIcon(god) {
      const name = godName(state.lang, god);
      const wrapper = element('span', { class: 'gicon', title: name });
      const img = element('img', {
        src: `${imgBase}/${god}.png`,
        alt: name,
        width: 20,
        height: 20,
        draggable: 'false',
      });

      img.addEventListener('error', () => {
        wrapper.replaceChildren(name.slice(0, 3));
        wrapper.classList.add('lbl');
      });

      wrapper.append(img);
      return wrapper;
    }

    /** A column header; clicking it sorts the table by that column. */
    function sortableHeader(content, column, sort, onSort, className = '', title = '') {
      const isSorted = sort.column === column;

      let classes = `${className} sortable`;
      if (isSorted) classes += ' sorted';

      let direction = null;
      let ariaSort = null;
      if (isSorted) {
        direction = sort.direction === 1 ? 'asc' : 'desc';
        ariaSort = sort.direction === 1 ? 'ascending' : 'descending';
      }

      return element(
        'th',
        {
          class: classes,
          'data-dir': direction,
          'aria-sort': ariaSort,
          title: title || null,
          onclick: () => onSort(column),
        },
        content,
      );
    }

    /** Click the sorted column again to flip the order; a new column starts A-Z for text, highest first for numbers. */
    function changeSort(sort, column, isTextColumn) {
      if (sort.column === column) {
        sort.direction = sort.direction === 1 ? -1 : 1;
      } else {
        sort.column = column;
        sort.direction = isTextColumn ? 1 : -1;
      }
    }

    function compareValues(a, b, direction) {
      if (typeof a === 'string' || typeof b === 'string') {
        return String(a).localeCompare(String(b)) * direction;
      }
      return (a - b) * direction;
    }

    /** The unit columns to show: units that anyone in `rows` has, of the kinds that are switched on. */
    function unitColumns(rows) {
      const unitIds = new Set();
      for (const counts of rows) {
        for (const [unitId, count] of Object.entries(counts)) {
          if (count > 0 && state.kinds.has(kindOf(unitId))) unitIds.add(unitId);
        }
      }

      return [...unitIds].sort((a, b) => {
        const byKind = KIND_ORDER[kindOf(a)] - KIND_ORDER[kindOf(b)];
        if (byKind !== 0) return byKind;

        const byPosition = (POSITION_OF_UNIT.get(a) ?? 999) - (POSITION_OF_UNIT.get(b) ?? 999);
        if (byPosition !== 0) return byPosition;

        return a.localeCompare(b);
      });
    }

    /** "3 h ago", plus a colour class: amber after a day, red after three days. */
    function ageOfData(updatedAt) {
      const label = timeAgo(state.lang, updatedAt, now());
      if (updatedAt === null) return { label, colour: '' };

      const hours = (now() - updatedAt) / HOUR;
      if (hours > 72) return { label, colour: 'red' };
      if (hours > 24) return { label, colour: 'amber' };
      return { label, colour: '' };
    }

    /** Add up the troops of every row. */
    function sumCounts(rows) {
      const total = {};
      for (const counts of rows) {
        for (const [unitId, count] of Object.entries(counts)) {
          total[unitId] = (total[unitId] ?? 0) + count;
        }
      }
      return total;
    }

    function renderTable() {
      tableArea.dataset.page = `${state.page}:${state.memberId}`;
      if (state.page === 'towns') {
        renderTownsTable();
      } else {
        renderPlayersTable();
      }
    }

    /* ---------- the players table ---------- */

    function renderPlayersTable() {
      const team = currentTeam();
      if (!team) return;

      const sort = state.sort.players;
      const membersWithData = team.members.filter((row) => row.state === 'data' && !!row.data);
      const troopsOf = (row) => playerTotals(row.data)[state.mode];
      const columns = unitColumns(membersWithData.map(troopsOf));

      // search
      const searchText = state.search.trim().toLowerCase();
      const rows = membersWithData.filter(
        (row) => !searchText || row.data.name.toLowerCase().includes(searchText),
      );

      // sort
      const sortValue = (row) => {
        if (sort.column === 'name') return row.data.name.toLowerCase();
        if (sort.column === 'alliance') return (row.data.alliance ?? '').toLowerCase();
        if (sort.column === 'towns') return row.data.towns.length;
        if (sort.column === 'updated') return row.updatedAt ?? 0;
        return troopsOf(row)[sort.column] ?? 0; // a unit column
      };
      rows.sort(
        (a, b) =>
          compareValues(sortValue(a), sortValue(b), sort.direction) || a.data.name.localeCompare(b.data.name),
      );

      const onSort = (column) => {
        changeSort(sort, column, column === 'name' || column === 'alliance');
        renderTable();
      };

      const head = element(
        'thead',
        {},
        element(
          'tr',
          {},
          sortableHeader(text('col.player'), 'name', sort, onSort, 'first'),
          sortableHeader(text('col.alliance'), 'alliance', sort, onSort, 'alliance'),
          sortableHeader(text('col.towns'), 'towns', sort, onSort, 'num'),
          sortableHeader(text('col.updated'), 'updated', sort, onSort, 'updated'),
          ...columns.map((unitId) =>
            sortableHeader(unitIcon(unitId), unitId, sort, onSort, 'unit', unitName(state.lang, unitId)),
          ),
        ),
      );

      const body = element('tbody', {});

      // one row per player with data; click it to see that player's towns
      for (const row of rows) {
        const age = ageOfData(row.updatedAt);
        const troops = troopsOf(row);
        body.append(
          element(
            'tr',
            { class: row.isYou ? 'clickable you' : 'clickable', onclick: () => showTowns(row.memberId) },
            element('td', { class: 'first' }, element('span', { class: 'pname' }, row.data.name)),
            element('td', { class: 'alliance' }, row.data.alliance ?? ''),
            element('td', { class: 'num' }, formatNumber(row.data.towns.length)),
            element('td', { class: `updated ${age.colour}` }, age.label),
            ...columns.map((unitId) => element('td', { class: 'unit' }, formatNumber(troops[unitId] ?? 0))),
          ),
        );
      }

      // members without (readable) data at the bottom
      let memberNumber = 0;
      for (const row of team.members.filter((member) => member.state !== 'data')) {
        memberNumber++;
        const name = row.isYou ? text('row.you') : text('row.member', { n: memberNumber });
        const note = row.state === 'unreadable' ? text('row.unreadable') : text('row.noData');
        body.append(
          element(
            'tr',
            { class: 'nodata' },
            element('td', { class: 'first' }, name, element('small', { class: 'note' }, note)),
            element('td', { colspan: 3 + columns.length }),
          ),
        );
      }

      // totals
      const total = sumCounts(rows.map(troopsOf));
      const townCount = rows.reduce((sum, row) => sum + row.data.towns.length, 0);
      const foot = element(
        'tfoot',
        {},
        element(
          'tr',
          {},
          element('td', { class: 'first' }, text('row.total')),
          element('td', { class: 'alliance' }, ''),
          element('td', { class: 'num' }, formatNumber(townCount)),
          element('td', { class: 'updated' }, ''),
          ...columns.map((unitId) => element('td', { class: 'unit' }, formatNumber(total[unitId] ?? 0))),
        ),
      );

      const table = element('table', {}, head, body, rows.length > 0 ? foot : null);
      const isEmpty = rows.length === 0 && team.members.length === 0;
      showTable(table, isEmpty);
    }

    /* ---------- the towns table of one player ---------- */

    function renderTownsTable() {
      const player = currentPlayer();
      if (!player) {
        state.page = 'players';
        renderPlayersTable();
        return;
      }

      const sort = state.sort.towns;
      const mode = state.townMode;
      const columns = unitColumns(player.towns.map((town) => town[mode]));

      const sortValue = (town) => {
        if (sort.column === 'name') return town.name.toLowerCase();
        if (sort.column === 'sea') return town.sea;
        if (sort.column === 'god') return town.god ?? '';
        if (sort.column === 'wall') return town.wall;
        return town[mode][sort.column] ?? 0; // a unit column
      };
      const towns = [...player.towns].sort(
        (a, b) => compareValues(sortValue(a), sortValue(b), sort.direction) || a.name.localeCompare(b.name),
      );

      const onSort = (column) => {
        changeSort(sort, column, column === 'name' || column === 'god');
        renderTable();
      };

      const head = element(
        'thead',
        {},
        element(
          'tr',
          {},
          sortableHeader(text('col.town'), 'name', sort, onSort, 'first'),
          sortableHeader(text('col.sea'), 'sea', sort, onSort, 'num'),
          sortableHeader(text('col.god'), 'god', sort, onSort, 'god'),
          sortableHeader(text('col.wall'), 'wall', sort, onSort, 'num'),
          ...columns.map((unitId) =>
            sortableHeader(unitIcon(unitId), unitId, sort, onSort, 'unit', unitName(state.lang, unitId)),
          ),
        ),
      );

      const body = element('tbody', {});
      for (const town of towns) {
        body.append(
          element(
            'tr',
            {},
            element('td', { class: 'first' }, element('span', { class: 'pname' }, town.name)),
            element('td', { class: 'num' }, town.sea ? String(town.sea) : ''),
            element('td', { class: 'god' }, town.god ? godIcon(town.god) : null),
            element('td', { class: 'num' }, town.wall > 0 ? String(town.wall) : ''),
            ...columns.map((unitId) =>
              element('td', { class: 'unit' }, formatNumber(town[mode][unitId] ?? 0)),
            ),
          ),
        );
      }

      const total = sumCounts(towns.map((town) => town[mode]));
      const foot = element(
        'tfoot',
        {},
        element(
          'tr',
          {},
          element('td', { class: 'first' }, text('row.total')),
          element('td', {}),
          element('td', {}),
          element('td', {}),
          ...columns.map((unitId) => element('td', { class: 'unit' }, formatNumber(total[unitId] ?? 0))),
        ),
      );

      const locale = NUMBER_LOCALE[state.lang];
      const summary = element(
        'div',
        { class: 'sub' },
        text('player.towns', { n: player.towns.length }),
        ' · ',
        text('player.culture', {
          level: player.cultureLevel,
          cp: player.cp.toLocaleString(locale),
          next: player.cpNext.toLocaleString(locale),
        }),
      );

      showTable(element('table', {}, head, body, foot), false, summary);
    }

    function showTable(table, isEmpty, above) {
      const content = [];
      if (above) content.push(above);

      if (isEmpty) {
        content.push(element('p', { class: 'empty' }, text('status.empty')));
      } else {
        content.push(table);
      }

      tableArea.replaceChildren(...content);
    }

    /* ---------- wiring ---------- */

    sync.onChange(render);
    store.watchMemberships(() => {
      render();
      sync.teamListChanged();
    });
    render(); // the window starts closed

    return {
      destroy() {
        hostElement.remove();
        menuItem.remove();
      },
      setOpen,
    };
  }

  const CSS = `
:host {
  all: initial;
}

* {
  box-sizing: border-box;
}

/* ---------- colours and font ---------- */

.window {
  --paper: #faf7f4;         /* window background */
  --paper-2: #f1ede9;       /* buttons, table footer */
  --paper-3: #e8e3de;       /* hover */
  --rule: #ddd7d1;          /* thin lines */
  --rule-2: #cbc4bd;        /* borders */
  --ink: #2a2421;           /* text */
  --muted: #6d625c;         /* quieter text */
  --accent: #ee8e75;        /* coral: selected things */
  --amber: #b4740f;         /* data older than a day */
  --red: #c0392b;           /* data older than three days */
  --green: #2e7d4f;         /* "your troops were updated" */
  --font: "Segoe UI", system-ui, -apple-system, Roboto, "Helvetica Neue", Arial, sans-serif;
}

/* ---------- the window: moved by its title bar, resized from the bottom-right corner ---------- */

.window {
  position: fixed;
  z-index: 2147483000;
  display: flex;
  flex-direction: column;
  min-width: 420px;
  min-height: 220px;
  overflow: hidden;
  resize: both;
  background: var(--paper);
  color: var(--ink);
  font: 12px/1.4 var(--font);
  border: 1px solid var(--rule-2);
  border-radius: 8px;
  box-shadow: 0 8px 28px rgba(40, 30, 25, .28);
}

.window.hidden {
  display: none;
}

/* ---------- title bar ---------- */

.head {
  flex: none;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 4px 10px;
  padding: 6px 8px 6px 10px;
  border-bottom: 1px solid var(--rule);
  background: var(--paper-2);
  cursor: move;
  user-select: none;
}

.title {
  display: flex;
  align-items: baseline;
  gap: 8px;
  min-width: 0;
}

.title-text {
  font-weight: 600;
  font-size: 13px;
}

.team-name {
  color: var(--muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 200px;
}

.actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px;
}

/* ---------- buttons and inputs ---------- */

.btn {
  display: inline-flex;
  align-items: center;
  margin: 0;
  padding: 3px 9px;
  font: 500 12px/1.4 var(--font);
  color: var(--ink);
  background: var(--paper);
  border: 1px solid var(--rule-2);
  border-radius: 6px;
  cursor: pointer;
  text-decoration: none;
}

.btn:hover {
  background: var(--paper-3);
}

.btn[disabled] {
  opacity: .5;
  cursor: default;
}

.btn.primary {
  background: var(--ink);
  border-color: var(--ink);
  color: var(--paper);
}

.btn.primary:hover {
  background: #453b36;
}

.btn.big {
  padding: 6px 16px;
  font-size: 13px;
}

.btn.link {
  background: transparent;
}

.btn.close {
  padding: 3px 7px;
  background: transparent;
  border-color: transparent;
  color: var(--muted);
}

.btn.close:hover {
  background: var(--paper-3);
  color: var(--ink);
}

.sel {
  margin: 0;
  padding: 3px 4px;
  max-width: 170px;
  font: 12px var(--font);
  color: var(--ink);
  background: var(--paper);
  border: 1px solid var(--rule-2);
  border-radius: 6px;
}

.search {
  margin: 0;
  padding: 3px 8px;
  width: 140px;
  font: 12px var(--font);
  color: var(--ink);
  background: var(--paper);
  border: 1px solid var(--rule-2);
  border-radius: 6px;
  outline: none;
}

.search:focus {
  border-color: var(--accent);
}

.search::placeholder {
  color: var(--muted);
}

/* ---------- toolbar: own / home / away, unit kinds, search, message ---------- */

.toolbar {
  flex: none;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 8px;
  padding: 6px 10px;
  border-bottom: 1px solid var(--rule);
}

.seg {
  display: inline-flex;
  gap: 2px;
  padding: 2px;
  border-radius: 6px;
  background: var(--paper-2);
}

.segbtn {
  margin: 0;
  padding: 2px 8px;
  font: 500 12px var(--font);
  color: var(--muted);
  background: transparent;
  border: 0;
  border-radius: 4px;
  cursor: pointer;
}

.segbtn:hover {
  color: var(--ink);
}

.segbtn.on {
  background: var(--paper);
  color: var(--ink);
  box-shadow: 0 0 0 1px var(--rule-2);
}

.chips {
  display: inline-flex;
  gap: 4px;
}

.chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  margin: 0;
  padding: 2px 8px;
  font: 500 12px var(--font);
  color: var(--muted);
  background: transparent;
  border: 1px solid var(--rule-2);
  border-radius: 6px;
  cursor: pointer;
}

.chip::before {
  content: "";
  width: 7px;
  height: 7px;
  border-radius: 50%;
  border: 1.5px solid var(--rule-2);
}

.chip.on {
  color: var(--ink);
}

.chip.on::before {
  background: var(--accent);
  border-color: var(--accent);
}

.who {
  font-size: 13px;
  font-weight: 600;
}

.msg {
  margin-left: auto;
  color: var(--green);
  font-weight: 500;
}

/* ---------- the table ---------- */

.scroll {
  flex: 1 1 auto;
  min-height: 0;
  overflow: auto;
  background: var(--paper);
}

.sub {
  position: sticky;
  left: 0;
  width: max-content;
  min-width: 100%;
  padding: 6px 10px;
  color: var(--muted);
  border-bottom: 1px solid var(--rule);
  background: var(--paper);
}

table {
  min-width: 100%;
  border-collapse: separate;
  border-spacing: 0;
  font-size: 12px;
  font-variant-numeric: tabular-nums;
}

th, td {
  height: 28px;
  padding: 0 6px;
  border-bottom: 1px solid var(--rule);
  background: var(--paper);
  white-space: nowrap;
  text-align: left;
}

thead th {
  position: sticky;
  top: 0;
  z-index: 3;
  height: 36px;
  border-bottom: 1px solid var(--rule-2);
  color: var(--muted);
  font-weight: 500;
  vertical-align: middle;
}

thead th.sortable {
  cursor: pointer;
  user-select: none;
}

thead th.sortable:hover,
thead th.sorted {
  color: var(--ink);
}

thead th.sorted::after {
  content: " ▲";
  font-size: 8px;
  color: var(--accent);
}

thead th.sorted[data-dir="desc"]::after {
  content: " ▼";
}

th.unit, td.unit {
  width: 48px;
  min-width: 48px;
  text-align: right;
}

th.unit {
  padding: 2px;
  text-align: center;
}

th.unit.sorted::after {
  display: block;
  text-align: center;
  line-height: 8px;
}

th.unit.sorted .uicon {
  box-shadow: 0 0 0 2px var(--paper), 0 0 0 3px var(--accent);
}

th.num, td.num {
  width: 48px;
  text-align: right;
}

th.alliance {
  min-width: 100px;
}

td.alliance {
  min-width: 100px;
  max-width: 140px;
  overflow: hidden;
  text-overflow: ellipsis;
  color: var(--muted);
}

/* "Updated" column: a coloured dot, amber after a day, red after three days */
td.updated, th.updated {
  min-width: 86px;
}

td.updated {
  color: var(--muted);
}

td.updated::before {
  content: "";
  display: inline-block;
  width: 6px;
  height: 6px;
  margin-right: 6px;
  border-radius: 50%;
  background: var(--green);
}

td.updated.amber {
  color: var(--amber);
}

td.updated.amber::before {
  background: var(--amber);
}

td.updated.red {
  color: var(--red);
  font-weight: 600;
}

td.updated.red::before {
  background: var(--red);
}

td.updated:empty::before {
  display: none;
}

/* the first column (player or town name) stays in view when scrolling sideways */
.first {
  position: sticky;
  left: 0;
  z-index: 2;
  min-width: 130px;
  max-width: 170px;
  overflow: hidden;
  text-overflow: ellipsis;
  box-shadow: 1px 0 0 var(--rule);
}

thead th.first {
  z-index: 4;
}

tbody tr.clickable {
  cursor: pointer;
}

tbody tr.clickable:hover td {
  background: var(--paper-2);
}

/* a small coral dot after your own name */
tbody tr.you .pname::after {
  content: "";
  display: inline-block;
  width: 6px;
  height: 6px;
  margin-left: 6px;
  border-radius: 50%;
  background: var(--accent);
  vertical-align: middle;
}

.pname {
  font-weight: 600;
}

tr.nodata td {
  color: var(--muted);
}

tr.nodata small.note {
  display: block;
  font-size: 11px;
}

/* totals row, always visible at the bottom */
tfoot td {
  position: sticky;
  bottom: 0;
  z-index: 3;
  background: var(--paper-2);
  border-top: 1px solid var(--rule-2);
  border-bottom: 0;
  font-weight: 600;
}

tfoot td.first {
  z-index: 5;
}

/* ---------- unit and god pictures ---------- */

td.god {
  width: 40px;
  text-align: center;
}

.uicon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  border-radius: 5px;
  overflow: hidden;
  vertical-align: middle;
}

.uicon img, .gicon img {
  display: block;
  width: 100%;
  height: 100%;
  object-fit: cover;
}

/* the short name shown when a picture cannot load */
.uicon.lbl {
  width: auto;
  min-width: 28px;
  padding: 0 4px;
  font-size: 10px;
  font-weight: 600;
  background: var(--paper-3);
  color: var(--ink);
}

.gicon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  vertical-align: middle;
}

.gicon.lbl {
  font-size: 10px;
  font-weight: 600;
}

/* ---------- messages in the middle of the window ---------- */

.center {
  flex: 1;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 16px;
  overflow: auto;
}

.card {
  max-width: 380px;
  padding: 16px 20px;
  text-align: center;
}

.card h2 {
  margin: 0 0 8px;
  font-size: 16px;
  font-weight: 600;
  color: var(--ink);
}

.card p {
  margin: 0 0 14px;
  font-size: 13px;
  line-height: 1.5;
  color: var(--muted);
}

.empty {
  padding: 16px;
  color: var(--muted);
}
`;

  /* ====================================================================================================
   * 9. TEAMMATES' TROOPS IN THE MAP TOOLTIP
   *
   * Adds your teammates' troops to the game's own town tooltip on the map.
   *   When you hover a town, the game shows a small box with the town name, player, points and alliance.
   *   If that town belongs to a teammate, a "Troopcounter" part is added to the bottom of that box:
   *   pictures of the town's god, wall level, phalanx and battering ram research, how old the information
   *   is, then the troops at home on one row and the troops that are out on one row.
   * It uses the team data downloaded earlier (by opening the window or a click on "Refresh").
   * Your own towns are skipped; the game already shows their troops.
   * ==================================================================================================== */

  /** The game's tooltip: the box with id "popup_content" holds a "town_tooltip" while a town is hovered. */
  const TOWN_TOOLTIP = '#popup_content .town_tooltip';
  /** Set as data-tc-done on a tooltip we already handled, so it is handled only once. */
  const HANDLED_MARK = 'tcDone';

  /** Town name and player name, read from the tooltip the game made (see feature-info/townhover.txt). */
  function readTooltip(tooltip) {
    // <h4>Town name<br>(optional extra line)</h4>: the name is the first line
    const heading = tooltip.querySelector('h4')?.textContent ?? '';
    const town = heading.trim().split('\n')[0].trim();

    // the table row whose icon is player.png holds the player name (in its second cell)
    const playerIcon = tooltip.querySelector('img[src$="/player.png"]');
    const playerCell = playerIcon?.closest('tr')?.querySelectorAll('td')[1];
    const player = playerCell?.textContent?.trim() ?? '';

    if (!town || !player) return null;
    return { town, player };
  }

  /**
   * One row of unit pictures (the game's own unit_counter cells, so the game's styles apply).
   * The row never wraps: all units of "Home" stay on one line, all units of "Out" on another.
   */
  function unitRow(lang, counts) {
    const row = document.createElement('div');
    row.className = 'units_tooltip_troops';
    row.style.cssText = 'display: flex; flex-wrap: nowrap; gap: 2px; margin: 0; padding: 0;';

    for (const unit of UNITS) {
      const count = counts[unit.id] ?? 0;
      if (count <= 0) continue;

      const cell = document.createElement('div');
      cell.className = 'unit_counter';
      cell.style.cssText = 'float: none; flex: 0 0 auto;';
      cell.title = unitName(lang, unit.id);

      const icon = document.createElement('div');
      icon.className = `icon unit_icon25x25 ${unit.id}`; // the game's own unit picture

      const amount = document.createElement('div');
      amount.className = 'tooltip_units_amount';
      amount.textContent = String(count);

      cell.append(icon, amount);
      row.append(cell);
    }

    return row;
  }

  /** A small line of text: the "Home" / "Out" labels, or "None". */
  function textLine(text, extraStyle = '') {
    const line = document.createElement('div');
    line.style.cssText = `font-size: 11px; line-height: 14px; margin: 3px 0 1px; ${extraStyle}`;
    line.textContent = text;
    return line;
  }

  /**
   * One of the game's own pictures, by its CSS class (the same classes the game uses):
   *   god_mini <god>                 the round god picture
   *   building_icon40x40 wall        the city wall
   *   research_icon research40x40 <research>   a research (phalanx, ram)
   * These pictures have their own size in the game, so the picture is scaled down to `size` once it is
   * on the page (see fitGamePictures). When the game has no such class, the name is shown as text instead.
   */
  function gamePicture(gameClasses, name, size, options = {}) {
    const frame = document.createElement('span');
    frame.title = name;
    frame.style.cssText =
      `position: relative; display: inline-block; flex: none; overflow: hidden; width: ${size}px; height: ${size}px;` +
      (options.round ? ' border-radius: 50%;' : '');

    const picture = document.createElement('div');
    picture.className = gameClasses;
    picture.dataset.tcFit = String(size);
    picture.style.cssText =
      'position: absolute; left: 0; top: 0; margin: 0; transform-origin: 0 0;' +
      (options.grey ? ' filter: grayscale(1); opacity: .45;' : '');

    frame.append(picture);
    return frame;
  }

  /** Scale every game picture in `section` to its size. Call it once the section is on the page. */
  function fitGamePictures(section) {
    for (const picture of section.querySelectorAll('[data-tc-fit]')) {
      const size = Number(picture.dataset.tcFit);
      // the size the game's CSS gives this class (readable even while the game still hides its tooltip)
      const gameStyle = getComputedStyle(picture);
      const width = parseFloat(gameStyle.width);
      const height = parseFloat(gameStyle.height);

      if (!(width > 0) || !(height > 0)) {
        // the game has no picture for this class: show the name instead
        const frame = picture.parentElement;
        frame.style.cssText = 'display: inline-block; flex: none;';
        frame.replaceChildren(frame.title);
        continue;
      }

      picture.style.transform = `scale(${size / Math.max(width, height)})`;
    }
  }

  /** The row of pictures: god (round), wall + level, phalanx, battering ram, and the age of the data. */
  function infoRow(lang, town, updatedAt, now) {
    const row = document.createElement('div');
    row.style.cssText = 'display: flex; align-items: center; gap: 6px; margin: 4px 0 2px; font-size: 11px;';

    // god
    if (town.god) {
      row.append(gamePicture(`god_mini ${town.god}`, godName(lang, town.god), 22, { round: true }));
    } else {
      const noGod = document.createElement('span');
      noGod.textContent = translate(lang, 'tip.noGod');
      row.append(noGod);
    }

    // wall picture + level
    const wallName = translate(lang, 'col.wall');
    const wall = document.createElement('span');
    wall.style.cssText = 'display: inline-flex; align-items: center; gap: 2px; font-weight: bold;';
    wall.title = `${wallName} ${town.wall}`;
    wall.append(gamePicture('building_icon40x40 wall', wallName, 18), String(town.wall));
    row.append(wall);

    // research: in colour when researched, grey when not
    row.append(researchPicture(lang, 'phalanx', 'tip.phalanx', town.phalanx));
    row.append(researchPicture(lang, 'ram', 'tip.ram', town.ram));

    // how old the data is
    const age = document.createElement('span');
    age.style.cssText = 'opacity: .8; margin-left: 2px;';
    age.textContent = timeAgo(lang, updatedAt, now);
    row.append(age);

    return row;
  }

  function researchPicture(lang, research, nameKey, researched) {
    const state = translate(lang, researched ? 'tip.researched' : 'tip.notResearched');
    const name = `${translate(lang, nameKey)}: ${state}`;
    return gamePicture(`research_icon research40x40 ${research}`, name, 20, { grey: !researched });
  }

  /**
   * The part added to the tooltip:
   *   (god) (wall) 25 (phalanx) (ram)  2 h ago
   *   Home
   *   [units on one row]
   *   Out
   *   [units on one row]
   */
  function townSection(lang, town, updatedAt, now) {
    const section = document.createElement('div');
    section.className = 'tc-tip';
    section.style.cssText = 'margin-top: 4px; white-space: nowrap;';
    section.title = 'Troopcounter';

    section.append(infoRow(lang, town, updatedAt, now));

    section.append(textLine(translate(lang, 'tip.home'), 'font-weight: bold;'));
    section.append(unitsOrNone(lang, town.home));

    section.append(textLine(translate(lang, 'tip.away'), 'font-weight: bold;'));
    section.append(unitsOrNone(lang, town.away));

    return section;
  }

  /** A row of units, or the word "None" when there are no units. */
  function unitsOrNone(lang, counts) {
    const hasUnits = Object.values(counts).some((count) => count > 0);
    if (hasUnits) return unitRow(lang, counts);
    return textLine(translate(lang, 'tip.none'), 'opacity: .8;');
  }

  /** Watch for the game's town tooltip and add the teammate's troops to it. */
  function startTownHover(deps) {
    const now = deps.now ?? Date.now;

    // decrypt the team data this browser already holds, so hovering is instant
    void deps.sync.decryptAllSaved();

    const addTroopsToTooltip = () => {
      const tooltip = document.querySelector(TOWN_TOOLTIP);
      if (!tooltip || tooltip.dataset[HANDLED_MARK]) return;
      tooltip.dataset[HANDLED_MARK] = '1';

      const hovered = readTooltip(tooltip);
      if (!hovered) return;

      const found = deps.sync.findTeammateTown(hovered.player, hovered.town);
      if (found) {
        const section = townSection(deps.lang(), found.town, found.updatedAt, now());
        tooltip.append(section);
        fitGamePictures(section);
      }
    };

    // the game rewrites the tooltip on every hover; this watcher only reacts when a town tooltip is there
    new MutationObserver(addTroopsToTooltip).observe(document.body, { childList: true, subtree: true });
  }

  /* ====================================================================================================
   * 10. TEXTS (TRANSLATIONS)
   *
   * All text the window shows, in English, Dutch, Greek and Italian.
   * ==================================================================================================== */

  const LANGS = ['en', 'nl', 'el', 'it'];
  const LANG_NAMES = { en: 'English', nl: 'Nederlands', el: 'Ελληνικά', it: 'Italiano' };

  const en = {
    'menu.title': 'Team troops',
    'panel.title': 'Troopcounter',
    'btn.close': 'Close',
    'btn.refresh': 'Refresh',
    'btn.updateNow': 'Update my troops now',
    'btn.openSite': 'Open website',
    'btn.back': 'Back to players',
    'btn.connect': 'Connect',
    'label.team': 'Team',
    'label.language': 'Language',
    'connect.title': 'Connect Troopcounter',
    'connect.text':
      'Join a team on the website to share your troops with your teammates. Then open this window again and press Refresh.',
    'status.loading': 'Loading…',
    'status.wrongKey': 'The key of this team does not match. Open your invite link again to fix it.',
    'status.dead': 'You are no longer a member of this team. Open the website to join again.',
    'status.offline': 'The team could not be loaded right now. Try again in a moment.',
    'status.empty': 'Nothing to show yet.',
    'update.done': 'Your troops were updated.',
    'update.failed': 'Updating did not work. Try again in a moment.',
    'update.notReady': 'The game is still loading. Try again in a moment.',
    'update.noTeam': 'There is no team for this world to update.',
    'mode.own': 'All own troops',
    'mode.home': 'At home',
    'mode.away': 'Away',
    'mode.support': 'Support',
    'kind.land': 'Land',
    'kind.naval': 'Naval',
    'kind.myth': 'Mythical',
    'col.player': 'Player',
    'col.alliance': 'Alliance',
    'col.towns': 'Towns',
    'col.updated': 'Updated',
    'col.town': 'Town',
    'col.sea': 'Sea',
    'col.god': 'God',
    'col.wall': 'Wall',
    'search.placeholder': 'Search player',
    'row.total': 'Total',
    'row.noData': 'No data yet',
    'row.unreadable': 'Unreadable data',
    'row.member': 'Member {n}',
    'row.you': 'You',
    'tip.home': 'Home',
    'tip.away': 'Out',
    'tip.none': 'None',
    'tip.noGod': 'none',
    'tip.phalanx': 'Phalanx',
    'tip.ram': 'Battering ram',
    'tip.researched': 'researched',
    'tip.notResearched': 'not researched',
    'ago.now': 'just now',
    'ago.min': '{n} min ago',
    'ago.hour': '{n} h ago',
    'ago.day': '{n} d ago',
    'ago.never': 'never',
    'player.culture': 'Culture level {level} · {cp} / {next} points',
    'player.towns': '{n} towns',
    'god.zeus': 'Zeus',
    'god.poseidon': 'Poseidon',
    'god.hera': 'Hera',
    'god.athena': 'Athena',
    'god.hades': 'Hades',
    'god.artemis': 'Artemis',
    'god.aphrodite': 'Aphrodite',
    'god.ares': 'Ares',
    'unit.sword': 'Swordsman',
    'unit.slinger': 'Slinger',
    'unit.archer': 'Archer',
    'unit.hoplite': 'Hoplite',
    'unit.rider': 'Horseman',
    'unit.chariot': 'Chariot',
    'unit.catapult': 'Catapult',
    'unit.minotaur': 'Minotaur',
    'unit.manticore': 'Manticore',
    'unit.zyklop': 'Cyclops',
    'unit.harpy': 'Harpy',
    'unit.medusa': 'Medusa',
    'unit.centaur': 'Centaur',
    'unit.pegasus': 'Pegasus',
    'unit.cerberus': 'Cerberus',
    'unit.fury': 'Fury',
    'unit.griffin': 'Griffin',
    'unit.calydonian_boar': 'Calydonian Boar',
    'unit.satyr': 'Satyr',
    'unit.spartoi': 'Spartoi',
    'unit.ladon': 'Ladon',
    'unit.godsent': 'Godsent',
    'unit.big_transporter': 'Transport ship',
    'unit.bireme': 'Bireme',
    'unit.attack_ship': 'Fire ship',
    'unit.demolition_ship': 'Demolition ship',
    'unit.small_transporter': 'Fast transport ship',
    'unit.trireme': 'Trireme',
    'unit.colonize_ship': 'Colony ship',
    'unit.sea_monster': 'Sea monster',
    'unit.siren': 'Siren',
    'unit.militia': 'Militia',
  };

  const nl = {
    'menu.title': 'Teamtroepen',
    'panel.title': 'Troopcounter',
    'btn.close': 'Sluiten',
    'btn.refresh': 'Ververs gegevens',
    'btn.updateNow': 'Update mijn troepen nu',
    'btn.openSite': 'Open website',
    'btn.back': 'Terug naar spelers',
    'btn.connect': 'Verbinden',
    'label.team': 'Team',
    'label.language': 'Taal',
    'connect.title': 'Troopcounter verbinden',
    'connect.text':
      'Word lid van een team op de website om je troepen met je teamgenoten te delen. Open daarna dit venster opnieuw en klik op Ververs gegevens.',
    'status.loading': 'Laden…',
    'status.wrongKey':
      'De sleutel van dit team klopt niet. Open je uitnodigingslink opnieuw om dit op te lossen.',
    'status.dead': 'Je bent geen lid meer van dit team. Open de website om opnieuw lid te worden.',
    'status.offline': 'Het team kon nu niet geladen worden. Probeer het zo meteen opnieuw.',
    'status.empty': 'Nog niets om te tonen.',
    'update.done': 'Je troepen zijn bijgewerkt.',
    'update.failed': 'Bijwerken is niet gelukt. Probeer het zo meteen opnieuw.',
    'update.notReady': 'Het spel is nog aan het laden. Probeer het zo meteen opnieuw.',
    'update.noTeam': 'Er is geen team voor deze wereld om bij te werken.',
    'mode.own': 'Alle eigen troepen',
    'mode.home': 'Thuis',
    'mode.away': 'Weg',
    'mode.support': 'Steun',
    'kind.land': 'Land',
    'kind.naval': 'Zee',
    'kind.myth': 'Mythisch',
    'col.player': 'Speler',
    'col.alliance': 'Alliantie',
    'col.towns': 'Steden',
    'col.updated': 'Bijgewerkt',
    'col.town': 'Stad',
    'col.sea': 'Zee',
    'col.god': 'God',
    'col.wall': 'Muur',
    'search.placeholder': 'Zoek speler',
    'row.total': 'Totaal',
    'row.noData': 'Nog geen gegevens',
    'row.unreadable': 'Onleesbare gegevens',
    'row.member': 'Lid {n}',
    'row.you': 'Jij',
    'tip.home': 'Thuis',
    'tip.away': 'Uit',
    'tip.none': 'Geen',
    'tip.noGod': 'geen',
    'tip.phalanx': 'Falanx',
    'tip.ram': 'Stormram',
    'tip.researched': 'onderzocht',
    'tip.notResearched': 'niet onderzocht',
    'ago.now': 'zojuist',
    'ago.min': '{n} min geleden',
    'ago.hour': '{n} u geleden',
    'ago.day': '{n} d geleden',
    'ago.never': 'nooit',
    'player.culture': 'Cultuurniveau {level} · {cp} / {next} punten',
    'player.towns': '{n} steden',
    'god.zeus': 'Zeus',
    'god.poseidon': 'Poseidon',
    'god.hera': 'Hera',
    'god.athena': 'Athena',
    'god.hades': 'Hades',
    'god.artemis': 'Artemis',
    'god.aphrodite': 'Aphrodite',
    'god.ares': 'Ares',
    'unit.sword': 'Zwaardvechter',
    'unit.slinger': 'Slingeraar',
    'unit.archer': 'Boogschutter',
    'unit.hoplite': 'Hopliet',
    'unit.rider': 'Ruiter',
    'unit.chariot': 'Strijdwagen',
    'unit.catapult': 'Katapult',
    'unit.minotaur': 'Minotaurus',
    'unit.manticore': 'Manticore',
    'unit.zyklop': 'Cycloop',
    'unit.harpy': 'Harpij',
    'unit.medusa': 'Medusa',
    'unit.centaur': 'Centaur',
    'unit.pegasus': 'Pegasus',
    'unit.cerberus': 'Cerberus',
    'unit.fury': 'Furie',
    'unit.griffin': 'Griffioen',
    'unit.calydonian_boar': 'Calydonische zwijn',
    'unit.satyr': 'Satyr',
    'unit.spartoi': 'Spartoi',
    'unit.ladon': 'Ladon',
    'unit.godsent': 'Godgezondene',
    'unit.big_transporter': 'Transportschip',
    'unit.bireme': 'Bireem',
    'unit.attack_ship': 'Brander',
    'unit.demolition_ship': 'Sloopschip',
    'unit.small_transporter': 'Snel transportschip',
    'unit.trireme': 'Trireem',
    'unit.colonize_ship': 'Kolonisatieschip',
    'unit.sea_monster': 'Zeemonster',
    'unit.siren': 'Sirene',
    'unit.militia': 'Militie',
  };

  const el = {
    'menu.title': 'Στρατεύματα ομάδας',
    'panel.title': 'Troopcounter',
    'btn.close': 'Κλείσιμο',
    'btn.refresh': 'Ανανέωση Δεδομένων',
    'btn.updateNow': 'Ενημέρωση των στρατευμάτων μου τώρα',
    'btn.openSite': 'Άνοιγμα ιστοσελίδας',
    'btn.back': 'Πίσω στους παίκτες',
    'btn.connect': 'Σύνδεση',
    'label.team': 'Ομάδα',
    'label.language': 'Γλώσσα',
    'connect.title': 'Σύνδεση του Troopcounter',
    'connect.text':
      'Μπείτε σε μια ομάδα στην ιστοσελίδα για να μοιράζεστε τα στρατεύματά σας με τους συμπαίκτες σας. Μετά ανοίξτε ξανά αυτό το παράθυρο και πατήστε Ανανέωση Δεδομένων.',
    'status.loading': 'Φόρτωση…',
    'status.wrongKey':
      'Το κλειδί αυτής της ομάδας δεν ταιριάζει. Ανοίξτε ξανά τον σύνδεσμο πρόσκλησης για να το διορθώσετε.',
    'status.dead': 'Δεν είστε πλέον μέλος αυτής της ομάδας. Ανοίξτε την ιστοσελίδα για να μπείτε ξανά.',
    'status.offline': 'Η ομάδα δεν μπόρεσε να φορτωθεί τώρα. Δοκιμάστε ξανά σε λίγο.',
    'status.empty': 'Δεν υπάρχει τίποτα για εμφάνιση ακόμα.',
    'update.done': 'Τα στρατεύματά σας ενημερώθηκαν.',
    'update.failed': 'Η ενημέρωση δεν πέτυχε. Δοκιμάστε ξανά σε λίγο.',
    'update.notReady': 'Το παιχνίδι φορτώνει ακόμα. Δοκιμάστε ξανά σε λίγο.',
    'update.noTeam': 'Δεν υπάρχει ομάδα για αυτόν τον κόσμο.',
    'mode.own': 'Όλα τα δικά του στρατεύματα',
    'mode.home': 'Στην πόλη',
    'mode.away': 'Εκτός',
    'mode.support': 'Υποστήριξη',
    'kind.land': 'Στεριά',
    'kind.naval': 'Ναυτικό',
    'kind.myth': 'Μυθικά',
    'col.player': 'Παίκτης',
    'col.alliance': 'Συμμαχία',
    'col.towns': 'Πόλεις',
    'col.updated': 'Ενημερώθηκε',
    'col.town': 'Πόλη',
    'col.sea': 'Θάλασσα',
    'col.god': 'Θεός',
    'col.wall': 'Τείχος',
    'search.placeholder': 'Αναζήτηση παίκτη',
    'row.total': 'Σύνολο',
    'row.noData': 'Δεν υπάρχουν δεδομένα ακόμα',
    'row.unreadable': 'Μη αναγνώσιμα δεδομένα',
    'row.member': 'Μέλος {n}',
    'row.you': 'Εσείς',
    'tip.home': 'Στην πόλη',
    'tip.away': 'Εκτός',
    'tip.none': 'Κανένα',
    'tip.noGod': 'κανένας',
    'tip.phalanx': 'Φάλαγγα',
    'tip.ram': 'Πολιορκητικός κριός',
    'tip.researched': 'ερευνήθηκε',
    'tip.notResearched': 'δεν έχει ερευνηθεί',
    'ago.now': 'μόλις τώρα',
    'ago.min': 'πριν από {n} λ.',
    'ago.hour': 'πριν από {n} ώ.',
    'ago.day': 'πριν από {n} ημ.',
    'ago.never': 'ποτέ',
    'player.culture': 'Πολιτισμικό επίπεδο {level} · {cp} / {next} πόντοι',
    'player.towns': '{n} πόλεις',
    'god.zeus': 'Δίας',
    'god.poseidon': 'Ποσειδώνας',
    'god.hera': 'Ήρα',
    'god.athena': 'Αθηνά',
    'god.hades': 'Άδης',
    'god.artemis': 'Άρτεμις',
    'god.aphrodite': 'Αφροδίτη',
    'god.ares': 'Άρης',
    'unit.sword': 'Ξιφομάχος',
    'unit.slinger': 'Σφενδονιστής',
    'unit.archer': 'Τοξότης',
    'unit.hoplite': 'Οπλίτης',
    'unit.rider': 'Ιππέας',
    'unit.chariot': 'Άρμα',
    'unit.catapult': 'Καταπέλτης',
    'unit.minotaur': 'Μινώταυρος',
    'unit.manticore': 'Μαντικόρας',
    'unit.zyklop': 'Κύκλωπας',
    'unit.harpy': 'Άρπυια',
    'unit.medusa': 'Μέδουσα',
    'unit.centaur': 'Κένταυρος',
    'unit.pegasus': 'Πήγασος',
    'unit.cerberus': 'Κέρβερος',
    'unit.fury': 'Ερινύα',
    'unit.griffin': 'Γρύπας',
    'unit.calydonian_boar': 'Καλυδώνιος Κάπρος',
    'unit.satyr': 'Σάτυρος',
    'unit.spartoi': 'Σπαρτοί',
    'unit.ladon': 'Λάδωνας',
    'unit.godsent': 'Θεόσταλτος',
    'unit.big_transporter': 'Μεταγωγικό πλοίο',
    'unit.bireme': 'Βιρέμη',
    'unit.attack_ship': 'Πυρπολικό',
    'unit.demolition_ship': 'Πλοίο κατεδάφισης',
    'unit.small_transporter': 'Γρήγορο μεταγωγικό',
    'unit.trireme': 'Τριήρης',
    'unit.colonize_ship': 'Αποικιακό πλοίο',
    'unit.sea_monster': 'Θαλάσσιο τέρας',
    'unit.siren': 'Σειρήνα',
    'unit.militia': 'Πολιτοφυλακή',
  };

  const it = {
    'menu.title': 'Truppe del team',
    'panel.title': 'Troopcounter',
    'btn.close': 'Chiudi',
    'btn.refresh': 'Aggiorna Dati',
    'btn.updateNow': 'Aggiorna ora le mie truppe',
    'btn.openSite': 'Apri il sito',
    'btn.back': 'Torna ai giocatori',
    'btn.connect': 'Collega',
    'label.team': 'Team',
    'label.language': 'Lingua',
    'connect.title': 'Collega Troopcounter',
    'connect.text':
      'Entra in un team sul sito per condividere le tue truppe con i compagni. Poi riapri questa finestra e premi Aggiorna Dati.',
    'status.loading': 'Caricamento…',
    'status.wrongKey':
      'La chiave di questo team non corrisponde. Apri di nuovo il link di invito per risolvere.',
    'status.dead': 'Non fai più parte di questo team. Apri il sito per entrare di nuovo.',
    'status.offline': 'Non è stato possibile caricare il team. Riprova tra un momento.',
    'status.empty': 'Ancora niente da mostrare.',
    'update.done': 'Le tue truppe sono state aggiornate.',
    'update.failed': 'Aggiornamento non riuscito. Riprova tra un momento.',
    'update.notReady': 'Il gioco si sta ancora caricando. Riprova tra un momento.',
    'update.noTeam': 'Non c’è nessun team per questo mondo.',
    'mode.own': 'Tutte le truppe proprie',
    'mode.home': 'In città',
    'mode.away': 'Fuori',
    'mode.support': 'Supporto',
    'kind.land': 'Terra',
    'kind.naval': 'Navali',
    'kind.myth': 'Mitiche',
    'col.player': 'Giocatore',
    'col.alliance': 'Alleanza',
    'col.towns': 'Città',
    'col.updated': 'Aggiornato',
    'col.town': 'Città',
    'col.sea': 'Mare',
    'col.god': 'Dio',
    'col.wall': 'Mura',
    'search.placeholder': 'Cerca giocatore',
    'row.total': 'Totale',
    'row.noData': 'Ancora nessun dato',
    'row.unreadable': 'Dati illeggibili',
    'row.member': 'Membro {n}',
    'row.you': 'Tu',
    'tip.home': 'In città',
    'tip.away': 'Fuori',
    'tip.none': 'Nessuna',
    'tip.noGod': 'nessuno',
    'tip.phalanx': 'Falange',
    'tip.ram': 'Ariete',
    'tip.researched': 'ricercato',
    'tip.notResearched': 'non ricercato',
    'ago.now': 'proprio ora',
    'ago.min': '{n} min fa',
    'ago.hour': '{n} h fa',
    'ago.day': '{n} g fa',
    'ago.never': 'mai',
    'player.culture': 'Livello culturale {level} · {cp} / {next} punti',
    'player.towns': '{n} città',
    'god.zeus': 'Zeus',
    'god.poseidon': 'Poseidone',
    'god.hera': 'Era',
    'god.athena': 'Atena',
    'god.hades': 'Ade',
    'god.artemis': 'Artemide',
    'god.aphrodite': 'Afrodite',
    'god.ares': 'Ares',
    'unit.sword': 'Spadaccino',
    'unit.slinger': 'Frombolieri',
    'unit.archer': 'Arciere',
    'unit.hoplite': 'Oplita',
    'unit.rider': 'Cavaliere',
    'unit.chariot': 'Cocchio',
    'unit.catapult': 'Catapulta',
    'unit.minotaur': 'Minotauro',
    'unit.manticore': 'Manticora',
    'unit.zyklop': 'Ciclope',
    'unit.harpy': 'Arpia',
    'unit.medusa': 'Medusa',
    'unit.centaur': 'Centauro',
    'unit.pegasus': 'Pegaso',
    'unit.cerberus': 'Cerbero',
    'unit.fury': 'Furia',
    'unit.griffin': 'Grifone',
    'unit.calydonian_boar': 'Cinghiale Calidonio',
    'unit.satyr': 'Satiro',
    'unit.spartoi': 'Spartoi',
    'unit.ladon': 'Ladone',
    'unit.godsent': 'Inviato degli dei',
    'unit.big_transporter': 'Nave da trasporto',
    'unit.bireme': 'Biremi',
    'unit.attack_ship': 'Nave incendiaria',
    'unit.demolition_ship': 'Nave demolitrice',
    'unit.small_transporter': 'Nave da trasporto veloce',
    'unit.trireme': 'Trireme',
    'unit.colonize_ship': 'Nave colonizzatrice',
    'unit.sea_monster': 'Mostro marino',
    'unit.siren': 'Sirena',
    'unit.militia': 'Milizia',
  };

  const DICT = { en, nl, el, it };

  /** True when `value` is one of the languages above. */
  function isLang(value) {
    return typeof value === 'string' && LANGS.includes(value);
  }

  /** Pick the language from the game's locale ("nl_NL") or market ("nl"); English when unknown. */
  function detectLang(game) {
    for (const gameSetting of [game?.locale_lang, game?.market_id]) {
      if (typeof gameSetting !== 'string') continue;

      const firstTwoLetters = gameSetting.slice(0, 2).toLowerCase();
      if (isLang(firstTwoLetters)) return firstTwoLetters;
    }
    return 'en';
  }

  /** The text for `key` in `lang` (English when missing), with {name} placeholders filled in from `params`. */
  function translate(lang, key, params) {
    let text = DICT[lang][key] ?? DICT.en[key] ?? key;

    if (params) {
      for (const [name, value] of Object.entries(params)) {
        text = text.split(`{${name}}`).join(String(value));
      }
    }

    return text;
  }

  /** The unit's name in `lang`; for a unit we have no name for, its id with spaces ("sea monster"). */
  function unitName(lang, unitId) {
    const key = `unit.${unitId}`;
    if (key in en) return translate(lang, key);
    return unitId.replace(/_/g, ' ');
  }

  /** The god's name in `lang`. */
  function godName(lang, god) {
    const key = `god.${god}`;
    if (key in en) return translate(lang, key);
    return god;
  }

  /** "just now", "5 min ago", "3 h ago", "2 days ago" or "never", for the time of the last upload. */
  function timeAgo(lang, updatedAt, now) {
    if (updatedAt === null) return translate(lang, 'ago.never');

    const MINUTE = 60_000;
    const HOUR = 60 * MINUTE;
    const DAY = 24 * HOUR;
    const elapsed = Math.max(0, now - updatedAt);

    if (elapsed < MINUTE) return translate(lang, 'ago.now');
    if (elapsed < HOUR) return translate(lang, 'ago.min', { n: Math.floor(elapsed / MINUTE) });
    if (elapsed < DAY) return translate(lang, 'ago.hour', { n: Math.floor(elapsed / HOUR) });
    return translate(lang, 'ago.day', { n: Math.floor(elapsed / DAY) });
  }

  /* ====================================================================================================
   * 11. START
   *
   * In the game: wait until it has loaded, then add the menu item and the window.
   * On the website: only the team link of section 7.
   * ==================================================================================================== */

  async function runGame() {
    const game = unsafeWindow;

    const loaded = await waitForGame(game);
    if (!loaded) return; // not a logged-in game page

    const world = String(game.Game?.world_id);
    const gameLanguage = detectLang(game.Game);
    const store = new Store(gmKV);

    const sync = new Sync({
      store,
      client: createClient(API_URL, gmTransport),
      collect: () => collect(game),
      world,
    });

    mountUi({
      sync,
      store,
      world,
      siteUrl: SITE_URL,
      imgBase: IMG_BASE,
      defaultLang: gameLanguage,
      updateNow: () => sync.uploadMyTroops(),
    });

    // the language picked in the window, or else the game's language
    const currentLanguage = () => {
      const picked = store.prefs().lang;
      return isLang(picked) ? picked : gameLanguage;
    };
    startTownHover({ sync, lang: currentLanguage });
  }

  function runSite() {
    startBridge({ ls: window.localStorage, gm: gmKV, doc: document, win: window, version: SCRIPT_VERSION });
  }

  async function run() {
    const onGamePage = location.hostname.endsWith('.grepolis.com');
    const onWebsite = location.origin === new URL(SITE_URL).origin;

    if (onGamePage) {
      await runGame();
    } else if (onWebsite) {
      runSite();
    }
  }

  void run();
})();
