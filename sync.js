/* GitHub 동기화 엔진 — 프롬프트 북 · 빠른 메모 공용 (파일 복사본)
 *
 * - 설정(토큰)은 두 앱이 같은 origin(apthink-cyber.github.io)을 쓰기 때문에
 *   공통 localStorage 키 `apthink:gh_sync_v1` 하나에 저장한다.
 *   → 한 앱에서 토큰을 넣으면 다른 앱도 자동으로 연결된다.
 * - 네트워크 요청은 api.github.com 으로만 나가며, 저장소 파일은 Contents API 로 읽고 쓴다.
 * - 토큰은 이 브라우저의 localStorage 에만 저장되고 어디에도 전송되지 않는다.
 * - `#sync=<토큰>` 링크로 들어오면 한 번에 연결된다 (autoConnect).
 *   코드에는 토큰 값을 넣지 않고, 주소의 해시에서 읽은 값만 쓴다.
 */
(function (global) {
  'use strict';

  var KEY = 'apthink:gh_sync_v1';
  var API = 'https://api.github.com';
  var OWNER = 'apthink-cyber';
  var REPO = 'my-sync-data';
  var BRANCH = 'main';
  var MAX_B64 = 900 * 1024; /* Contents API 단일 파일 권장 한도(약 1MB) 아래로 */
  /* 미디어는 원본 10MB까지: JSON 안 base64 + 파일 base64 두 겹으로 약 18.7MB가 된다 */
  var MAX_RAW_B64 = 20 * 1024 * 1024;

  /* ---------------- 설정 ---------------- */
  function readCfg() {
    try {
      var raw = localStorage.getItem(KEY);
      if (!raw) return null;
      var o = JSON.parse(raw);
      if (!o || typeof o.token !== 'string' || !o.token.trim()) return null;
      return {
        token: o.token.trim(),
        owner: o.owner || OWNER,
        repo: o.repo || REPO,
        branch: o.branch || BRANCH,
        savedAt: o.savedAt || ''
      };
    } catch (e) {
      return null;
    }
  }

  function writeCfg(cfg) {
    var o = {
      owner: cfg.owner || OWNER,
      repo: cfg.repo || REPO,
      branch: cfg.branch || BRANCH,
      token: String(cfg.token || '').trim(),
      savedAt: new Date().toISOString()
    };
    localStorage.setItem(KEY, JSON.stringify(o));
    return readCfg();
  }

  function clearCfg() {
    try { localStorage.removeItem(KEY); } catch (e) {}
  }

  /* ---------------- base64 (UTF-8) ---------------- */
  function b64(str) {
    var bytes = new TextEncoder().encode(String(str));
    var bin = '';
    for (var i = 0; i < bytes.length; i += 0x8000) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    }
    return btoa(bin);
  }
  function unb64(s) {
    var bin = atob(String(s || '').replace(/\s+/g, ''));
    var bytes = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder().decode(bytes);
  }

  /* ---------------- HTTP ---------------- */
  function enc(s) { return encodeURIComponent(String(s)); }

  function headers(cfg, withBody) {
    var h = {
      'Authorization': 'Bearer ' + cfg.token,
      'Accept': 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28'
    };
    if (withBody) h['Content-Type'] = 'application/json';
    return h;
  }

  function err(status, message, extra) {
    var e = new Error(message || ('HTTP ' + status));
    e.status = status;
    if (extra) e.extra = extra;
    return e;
  }

  function describe(e) {
    var s = e && e.status;
    if (s === 401) return '토큰이 올바르지 않거나 만료됐어요. 토큰을 다시 넣어 주세요.';
    if (s === 403) {
      return '토큰 권한이 부족해요. 이 저장소의 Contents: Read and write 권한이 필요해요.';
    }
    if (s === 404) return '저장소나 파일을 찾을 수 없어요. 토큰에 ' + OWNER + '/' + REPO + ' 접근 권한이 있는지 확인해 주세요.';
    if (s === 409) return '다른 기기에서 먼저 저장했어요. 다시 동기화해 주세요.';
    if (s === 422) return '저장 요청이 거절됐어요(파일 크기나 형식 확인).';
    if (e && e.tooLarge) return '데이터가 너무 커서 한 파일로 저장할 수 없어요.';
    if (!s) return 'api.github.com 에 연결하지 못했어요. 네트워크 상태 또는 회사 PC의 접속 차단을 확인해 주세요.';
    return '동기화에 실패했어요 (' + s + ')';
  }

  async function test(cfg) {
    cfg = cfg || readCfg();
    if (!cfg) return { ok: false, kind: 'noconfig', message: '토큰이 아직 없어요. 토큰을 넣고 연결해 주세요.' };
    var url = API + '/repos/' + enc(cfg.owner) + '/' + enc(cfg.repo);
    var t0 = Date.now();
    var r;
    try {
      r = await fetch(url, { headers: headers(cfg), cache: 'no-store' });
    } catch (e) {
      return {
        ok: false, kind: 'network',
        message: '네트워크에서 api.github.com 에 닿지 못했어요. 회사 PC라면 사내 네트워크에서 api.github.com 접속이 차단된 것 같아요. 휴대폰 데이터나 다른 네트워크에서 다시 시도해 주세요.'
      };
    }
    var ms = Date.now() - t0;
    if (r.ok) {
      var j = await r.json().catch(function () { return {}; });
      return {
        ok: true, kind: 'ok', ms: ms,
        private: !!j.private,
        defaultBranch: j.default_branch || '',
        htmlUrl: j.html_url || ('https://github.com/' + cfg.owner + '/' + cfg.repo),
        message: (j.private ? '비공개 저장소에 정상 연결됐어요 (응답 ' + ms + 'ms)' : '연결됐지만 이 저장소가 공개 상태예요. 비공개로 바꿔 주세요. (응답 ' + ms + 'ms)')
      };
    }
    if (r.status === 401) return { ok: false, kind: 'auth', ms: ms, message: '토큰이 올바르지 않거나 만료됐어요. 새 토큰을 발급해 다시 넣어 주세요.' };
    if (r.status === 403) return { ok: false, kind: 'perm', ms: ms, message: '토큰 권한이 부족해요. Fine-grained 토큰에서 ' + cfg.owner + '/' + cfg.repo + ' 를 선택하고 Contents: Read and write 를 주세요.' };
    if (r.status === 404) return { ok: false, kind: 'notfound', ms: ms, message: '저장소를 찾을 수 없어요. 토큰의 Repository access 에 ' + cfg.owner + '/' + cfg.repo + ' 가 들어 있는지 확인해 주세요.' };
    return { ok: false, kind: 'http', ms: ms, message: 'GitHub 응답 오류 (' + r.status + ')' };
  }

  /* 1MB 초과 파일의 본문 읽기
   * Contents API는 1MB가 넘는 파일에 본문을 담지 않는다(encoding: none).
   * 이때는 raw 미디어 타입으로 본문을 받고, 그것도 안 되면 서명된 download_url 로 받는다. */
  async function fetchLargeText(url, downloadUrl, cfg) {
    var h = headers(cfg);
    h['Accept'] = 'application/vnd.github.raw';
    var r = await fetch(url, { headers: h, cache: 'no-store' });
    if (r.ok) return b64(await r.text());
    if (downloadUrl) {
      var r2 = await fetch(downloadUrl, { cache: 'no-store' });
      if (r2.ok) return b64(await r2.text());
      throw err(r2.status, '');
    }
    throw err(r.status, '');
  }

  /* 파일 읽기: 없으면 {missing:true} */
  async function pull(path, cfg) {
    cfg = cfg || readCfg();
    if (!cfg) throw err(0, '토큰 설정이 없습니다.');
    var url = API + '/repos/' + enc(cfg.owner) + '/' + enc(cfg.repo) + '/contents/' + path + '?ref=' + enc(cfg.branch);
    var r = await fetch(url, { headers: headers(cfg), cache: 'no-store' });
    if (r.status === 404) {
      /* 파일이 없는 것인지 저장소 접근이 안 되는 것인지 구분 */
      var t = await test(cfg);
      if (!t.ok) throw err(t.kind === 'notfound' ? 404 : (t.kind === 'auth' ? 401 : 0), t.message);
      return { missing: true, path: path };
    }
    if (!r.ok) throw err(r.status, '');
    var j = await r.json();
    if (Array.isArray(j)) throw err(0, '폴더 경로입니다.');
    var text;
    if (!j.content && j.encoding === 'none') {
      text = unb64(await fetchLargeText(url, j.download_url, cfg));
    } else {
      text = unb64(j.content);
    }
    var doc = null;
    try { doc = JSON.parse(text); } catch (e) { throw err(0, '저장된 JSON 을 읽지 못했어요.'); }
    return { doc: doc, sha: j.sha, size: j.size, path: path };
  }

  async function put(path, obj, sha, message, cfg) {
    cfg = cfg || readCfg();
    if (!cfg) throw err(0, '토큰 설정이 없습니다.');
    var body = JSON.stringify(obj);
    var content = b64(body);
    if (content.length > MAX_B64) {
      var e = err(0, '데이터가 너무 큽니다.'); e.tooLarge = true; throw e;
    }
    var payload = { message: message || ('sync ' + new Date().toISOString()), content: content, branch: cfg.branch };
    if (sha) payload.sha = sha;
    var url = API + '/repos/' + enc(cfg.owner) + '/' + enc(cfg.repo) + '/contents/' + path;
    var r = await fetch(url, { method: 'PUT', headers: headers(cfg, true), body: JSON.stringify(payload) });
    if (r.status === 409 || r.status === 422) {
      var j = await r.json().catch(function () { return {}; });
      if (r.status === 422 && /sha/i.test(String(j.message || '')) && /wasn'?t supplied|already exists|does not match/i.test(String(j.message || ''))) {
        return { conflict: true, reason: 'sha', body: j };
      }
      if (r.status === 409) return { conflict: true, reason: 'conflict', body: j };
      throw err(r.status, '');
    }
    if (!r.ok) throw err(r.status, '');
    var out = await r.json().catch(function () { return {}; });
    return { sha: (out.content && out.content.sha) || '', commit: (out.commit && out.commit.sha) || '' };
  }

  /* 미디어처럼 큰 파일: base64 로 받은 데이터를 그대로 저장 */
  async function putRaw(path, b64data, message, cfg) {
    cfg = cfg || readCfg();
    if (!cfg) throw err(0, '토큰 설정이 없습니다.');
    if (b64data.length > MAX_RAW_B64) {
      var e = err(0, '파일이 너무 큽니다.'); e.tooLarge = true; throw e;
    }
    var url = API + '/repos/' + enc(cfg.owner) + '/' + enc(cfg.repo) + '/contents/' + path;
    var r = await fetch(url, {
      method: 'PUT', headers: headers(cfg, true),
      body: JSON.stringify({ message: message || ('media ' + new Date().toISOString()), content: b64data, branch: cfg.branch })
    });
    if (r.status === 422) {
      var j = await r.json().catch(function () { return {}; });
      if (/sha/i.test(String(j.message || ''))) return { exists: true };
      throw err(r.status, '');
    }
    if (!r.ok) throw err(r.status, '');
    var out = await r.json().catch(function () { return {}; });
    return { sha: (out.content && out.content.sha) || '' };
  }

  async function getRaw(path, cfg) {
    cfg = cfg || readCfg();
    if (!cfg) throw err(0, '토큰 설정이 없습니다.');
    var url = API + '/repos/' + enc(cfg.owner) + '/' + enc(cfg.repo) + '/contents/' + path + '?ref=' + enc(cfg.branch);
    var r = await fetch(url, { headers: headers(cfg), cache: 'no-store' });
    if (r.status === 404) return { missing: true };
    if (!r.ok) throw err(r.status, '');
    var j = await r.json();
    var content = String(j.content || '').replace(/\s+/g, '');
    if (!content && j.encoding === 'none') {
      content = await fetchLargeText(url, j.download_url, cfg);
    }
    return { content: content, sha: j.sha, size: j.size };
  }

  async function remove(path, sha, message, cfg) {
    cfg = cfg || readCfg();
    if (!cfg) throw err(0, '토큰 설정이 없습니다.');
    var url = API + '/repos/' + enc(cfg.owner) + '/' + enc(cfg.repo) + '/contents/' + path;
    var r = await fetch(url, {
      method: 'DELETE', headers: headers(cfg, true),
      body: JSON.stringify({ message: message || ('delete ' + new Date().toISOString()), sha: sha, branch: cfg.branch })
    });
    if (r.status === 404) return { missing: true };
    if (!r.ok) throw err(r.status, '');
    return { ok: true };
  }

  /* 다른 앱/탭에서 설정이 바뀌면 알림 */
  function onConfigChange(cb) {
    window.addEventListener('storage', function (e) {
      if (e.key !== KEY) return;
      cb(readCfg());
    });
  }

  /* ---------------- URL 해시(#sync=토큰) 원클릭 연결 --------------
   * 대화·메시지로 받은 `https://apthink-cyber.github.io/quick-memo/#sync=<토큰>` 링크를
   * 한 번 열면 토큰을 저장하고 주소창에서 해시를 지운 뒤 앱이 바로 동기화한다.
   * 저장 위치는 두 앱이 함께 쓰는 공통 키라서, 링크를 연 앱과 같은 origin 의
   * 다른 앱(프롬프트 북 ↔ 빠른 메모)도 같이 연결된다.
   * 여기에는 토큰 값을 적지 않는다 — 해시에서 읽은 값만 쓴다.
   */
  var HASH_MIN = 8;
  var HASH_MAX = 255;

  /* 해시에서 `sync` 값을 꺼낸다. 없거나 토큰 모양이 아니면 '' */
  function hashToken() {
    var h = String(location.hash || '');
    if (h.length < 2) return '';
    var raw = h.charAt(0) === '#' ? h.slice(1) : h;
    var val = '';
    try {
      var p = new URLSearchParams(raw);
      val = p.get('sync') || '';
    } catch (e) { val = ''; }
    if (!val) {
      var m = /(?:^|[&;])sync=([^&;]*)/.exec(raw);
      if (m) {
        try { val = decodeURIComponent(m[1]); } catch (e2) { val = m[1]; }
      }
    }
    val = String(val || '').trim();
    if (val.length < HASH_MIN || val.length > HASH_MAX) return '';
    /* 토큰은 URL 에 안전한 문자만 쓴다 (github_pat_... · ghp_...) */
    if (!/^[A-Za-z0-9_.\-]+$/.test(val)) return '';
    return val;
  }

  /* 주소창·브라우저 히스토리에서 해시를 지운다 (토큰이 남지 않게) */
  function stripHash() {
    try {
      history.replaceState(null, '', location.pathname + location.search);
    } catch (e) {
      try { location.hash = ''; } catch (e2) {}
    }
  }

  /* 해시에 토큰이 있으면 공통 설정에 저장하고 해시를 지운다. 저장했으면 true */
  function takeHashToken() {
    var token = hashToken();
    if (!token) return false;
    writeCfg({ token: token, owner: OWNER, repo: REPO, branch: BRANCH });
    stripHash();
    return true;
  }

  /* 앱 시작 시 호출한다.
   * opts.sync    : 토큰을 저장한 뒤 바로 실행할 동기화 함수 (doSync)
   * opts.onSaved : 저장 직후 UI 갱신용 콜백
   * opts.onResult: 연결 처리(저장 + 동기화)가 끝나면 결과를 받는 콜백
   * 해시 링크가 없으면 { ok:false, reason:'nohash' } 를 바로 돌려준다.
   * 앱이 이미 열려 있는 상태에서 링크를 누르면(주소만 바뀌고 다시 읽지 않음)
   * hashchange 로도 같은 처리를 한다. */
  var hashWatched = false;
  function watchHash(opts) {
    if (hashWatched) return;
    hashWatched = true;
    window.addEventListener('hashchange', function () {
      if (!hashToken()) return;
      autoConnect(opts);
    });
  }

  async function autoConnect(opts) {
    opts = opts || {};
    watchHash(opts);
    if (!takeHashToken()) return { ok: false, reason: 'nohash' };
    /* 주소창·히스토리에 토큰이 남지 않도록 한 번 더 지운다 (늘게 덮어쓰이는 경우 대본) */
    setTimeout(stripHash, 0);
    setTimeout(stripHash, 400);
    var out = { ok: true, owner: OWNER, repo: REPO, branch: BRANCH, sync: null };
    try {
      if (typeof opts.onSaved === 'function') opts.onSaved();
    } catch (e) {}
    if (typeof opts.sync === 'function') {
      try {
        out.sync = await opts.sync();
      } catch (e) {
        out.sync = { ok: false, message: (e && e.message) || '' };
      }
    }
    try {
      if (typeof opts.onResult === 'function') opts.onResult(out);
    } catch (e) {}
    return out;
  }

  global.GHSync = {
    KEY: KEY, OWNER: OWNER, REPO: REPO, BRANCH: BRANCH,
    readCfg: readCfg, writeCfg: writeCfg, clearCfg: clearCfg,
    test: test, pull: pull, put: put, putRaw: putRaw, getRaw: getRaw, remove: remove,
    describe: describe, b64: b64, unb64: unb64, onConfigChange: onConfigChange,
    hashToken: hashToken, takeHashToken: takeHashToken, autoConnect: autoConnect
  };
})(window);
