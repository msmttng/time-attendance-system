/**
 * スマート打刻システム - フロントエンドロジック
 */

// --- 設定 ---
// GASをデプロイしたあとに発行されるWebアプリのURL
const GAS_WEB_APP_URL = 'https://script.google.com/macros/s/AKfycbzL9bLmEB9EAy5dyeFUpZfn5OIpXW3ILWTLBvCfKb7adYbheY-23spINckRHRJRfBiU/exec';

const USERS_CACHE_KEY = 'ta_users_v2';      // { day: 'YYYY-MM-DD', data: { id: { name, todayStatus } } }
const STATUS_TIMEOUT_MS = 8000;             // 打刻状況の確認を待つ時間
const SUBMIT_TIMEOUT_MS = 25000;            // 打刻の送信を待つ時間
const REFRESH_MIN_INTERVAL_MS = 60000;      // 画面に戻ったときの再読み込みの間隔

let statusReqSeq = 0;
let statusTimeoutTimer = null;
let lastUsersFetchAt = 0;
let clockDay = '';
let submitting = false;

function isDemoMode() {
    return GAS_WEB_APP_URL.includes('YOUR_SCRIPT_ID_HERE');
}

// 端末の日付（YYYY-MM-DD）
function localDayStr(d) {
    const dt = d || new Date();
    return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
}

// --- 従業員リストと打刻状況の控え（端末内） ---
function readUsersCache() {
    try {
        const raw = localStorage.getItem(USERS_CACHE_KEY);
        if (!raw) return null;
        const obj = JSON.parse(raw);
        if (!obj || typeof obj.data !== 'object' || obj.data === null) return null;
        return obj;
    } catch (e) {
        return null;
    }
}

function writeUsersCache(data) {
    try {
        localStorage.setItem(USERS_CACHE_KEY, JSON.stringify({ day: localDayStr(), data: data }));
    } catch (e) { /* 保存できなくても動作は続ける */ }
}

// 控えにある「今日の打刻状況」。日付が変わっていたら使わない
function cachedStatusOf(userId) {
    const cache = readUsersCache();
    if (!cache || cache.day !== localDayStr()) return null;
    const user = cache.data[userId];
    return (user && user.todayStatus) ? user.todayStatus : null;
}

function setCachedStatus(userId, status) {
    const cache = readUsersCache();
    if (!cache || !cache.data[userId]) return;
    if (cache.day !== localDayStr()) {
        // 日付が変わっていたら、全員分の状況を捨ててから書く
        for (const id in cache.data) delete cache.data[id].todayStatus;
    }
    if (status) cache.data[userId].todayStatus = status;
    else delete cache.data[userId].todayStatus;
    writeUsersCache(cache.data);
}

// --- 時計機能 ---
function updateClock() {
    const now = new Date();

    // 日付フォーマット (例: 6月2日 (火))
    const days = ['日', '月', '火', '水', '木', '金', '土'];
    const dateStr = `${now.getMonth() + 1}月${now.getDate()}日 (${days[now.getDay()]})`;

    // 時刻フォーマット (例: 15:45:02)
    const hours = String(now.getHours()).padStart(2, '0');
    const minutes = String(now.getMinutes()).padStart(2, '0');
    const seconds = String(now.getSeconds()).padStart(2, '0');
    const timeStr = `${hours}:${minutes}:${seconds}`;

    const dateEl = document.getElementById('date-display');
    const timeEl = document.getElementById('time-display');
    if (dateEl) dateEl.textContent = dateStr;
    if (timeEl) timeEl.textContent = timeStr;

    // 日付が変わったら、前の日の打刻状況を捨てて読み直す（画面を開いたままの端末向け）
    const today = localDayStr(now);
    if (clockDay && clockDay !== today && document.getElementById('user-select')) {
        clockDay = today;
        initUserSelect();
        handleUserChange();
    }
    clockDay = today;
}

// 1秒ごとに時計を更新
setInterval(updateClock, 1000);

document.addEventListener('DOMContentLoaded', () => {
    updateClock(); // 初回実行

    const select = document.getElementById('user-select');
    if (!select) return; // 管理画面では打刻用の部品がないので何もしない

    initUserSelect(); // ユーザーリストの生成
    select.addEventListener('change', handleUserChange);

    // 画面に戻ってきたとき（タブの切り替え・スリープ明け）は最新の状況に読み直す
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState !== 'visible' || submitting) return;
        if (Date.now() - lastUsersFetchAt < REFRESH_MIN_INTERVAL_MS) return;
        initUserSelect();
        handleUserChange();
    });
});

// --- 打刻ボタンの状態 ---
function setButtons(inEnabled, outEnabled) {
    const btnIn = document.getElementById('btn-clock-in');
    const btnOut = document.getElementById('btn-clock-out');
    if (!btnIn || !btnOut) return;
    btnIn.disabled = !inEnabled;
    btnOut.disabled = !outEnabled;
    btnIn.style.opacity = inEnabled ? '1' : '0.4';
    btnOut.style.opacity = outEnabled ? '1' : '0.4';
}

function setUserStatusText(text, kind) {
    const el = document.getElementById('user-status');
    if (!el) return;
    el.textContent = text || '';
    el.className = 'user-status' + (kind ? ` user-status-${kind}` : '');
}

// 打刻状況（none / in / out）に合わせてボタンと表示を切り替える
function applyPunchStatus(status) {
    if (status === 'none') {
        setButtons(true, false);
        setUserStatusText('今日はまだ出勤していません', 'none');
    } else if (status === 'in') {
        setButtons(false, true);
        setUserStatusText('出勤中です', 'in');
    } else if (status === 'out') {
        setButtons(false, false);
        setUserStatusText('今日は退勤済みです', 'out');
    } else {
        // 状況が分からないときは両方押せるようにする（二重打刻は記録先で止まる）
        setButtons(true, true);
        setUserStatusText('', '');
    }
}

// ユーザー変更時の打刻ステータス判定
async function handleUserChange() {
    const userSelect = document.getElementById('user-select');
    if (!userSelect) return;
    const userId = userSelect.value;

    // 前の確認が残っていても、その結果は使わない
    statusReqSeq++;
    const currentSeq = statusReqSeq;

    if (!userId) {
        setButtons(true, true);
        setUserStatusText('', '');
        return;
    }
    if (isDemoMode()) return;

    // まず控えの状況をすぐ出し、そのあと必ず記録先に確かめる
    // （出退勤スイッチやほかの端末で打刻されていることがあるため）
    const cached = cachedStatusOf(userId);
    if (cached) {
        applyPunchStatus(cached);
    } else {
        setButtons(true, true);
        setUserStatusText('打刻の状況を確認しています…', 'checking');
    }

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), STATUS_TIMEOUT_MS);

    try {
        const response = await fetch(`${GAS_WEB_APP_URL}?action=get_punch_status&userId=${encodeURIComponent(userId)}`, { signal: controller.signal });
        const result = await response.json();
        if (currentSeq !== statusReqSeq) return;

        if (result.status === 'success' && result.data) {
            setCachedStatus(userId, result.data.status);
            applyPunchStatus(result.data.status);
        } else if (!cached) {
            applyPunchStatus(null);
        }
    } catch (error) {
        if (currentSeq !== statusReqSeq) return;
        console.error('打刻ステータスの取得に失敗:', error);
        if (!cached) applyPunchStatus(null);
    } finally {
        clearTimeout(timeoutId);
    }
}

function buildSelectOptions(select, data) {
    const currentValue = select.value;
    select.innerHTML = '<option value="" disabled selected>選択してください</option>';
    for (const [id, user] of Object.entries(data)) {
        const option = document.createElement('option');
        option.value = id;
        option.textContent = user.name;
        select.appendChild(option);
    }
    // 選んでいた人が一覧に残っていれば、選んだままにする
    if (currentValue && data[currentValue]) select.value = currentValue;
}

// GASから従業員リストを取得してプルダウンを生成
async function initUserSelect() {
    const select = document.getElementById('user-select');
    if (!select) return;

    if (isDemoMode()) {
        select.innerHTML = '<option value="" disabled selected>選択してください</option><option value="user001">山田 太郎 (デモ)</option><option value="user002">佐藤 花子 (デモ)</option>';
        return;
    }

    const cache = readUsersCache();
    if (cache) {
        buildSelectOptions(select, cache.data);
    } else if (select.options.length <= 1) {
        select.innerHTML = '<option value="" disabled selected>読み込み中...</option>';
    }

    lastUsersFetchAt = Date.now();
    try {
        const response = await fetch(`${GAS_WEB_APP_URL}?action=get_users`);
        const result = await response.json();

        if (result.status === 'success' && result.data) {
            writeUsersCache(result.data);
            if (submitting) return; // 送信中は一覧を作り直さない
            const before = select.value;
            buildSelectOptions(select, result.data);
            if (before && select.value === before) {
                // 選んでいる人の状況を、いま取った最新のものに合わせる
                statusReqSeq++;
                applyPunchStatus(result.data[before].todayStatus || null);
            } else if (before) {
                handleUserChange();
            }
        }
    } catch (error) {
        console.error('従業員リストの取得に失敗:', error);
        if (!cache) {
            select.innerHTML = '<option value="" disabled selected>通信エラー（画面を読み込み直してください）</option>';
        }
    }
}

// --- 打刻送信機能 ---
async function submitAttendance(type) {
    const userSelect = document.getElementById('user-select');
    const userId = userSelect.value;

    // バリデーション
    if (!userId) {
        showStatus('ユーザーを選択してください。', 'error');
        return;
    }
    if (submitting) return; // 連打防止
    submitting = true;

    const userName = userSelect.options[userSelect.selectedIndex].text;
    const actionText = type === 'in' ? '出勤' : '退勤';

    setButtons(false, false);
    statusReqSeq++; // 確認中の結果でボタンが戻らないようにする

    // ローディング表示
    const overlay = document.getElementById('loading-overlay');
    overlay.classList.remove('hidden');

    if (isDemoMode()) {
        setTimeout(() => {
            showStatus(`[デモモード] ${userName} さん、${actionText}の打刻が完了しました。（連携未設定）`, 'success');
            userSelect.value = '';
            overlay.classList.add('hidden');
            submitting = false;
            handleUserChange();
        }, 1000);
        return;
    }

    const payload = {
        userId: userId,
        userName: userName,
        type: type, // 'in' or 'out'
        timestamp: new Date().toISOString(),
    };

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), SUBMIT_TIMEOUT_MS);
    let keepSelection = false;

    try {
        const response = await fetch(GAS_WEB_APP_URL, {
            method: 'POST',
            headers: {
                'Content-Type': 'text/plain;charset=utf-8',
            },
            body: JSON.stringify(payload),
            signal: controller.signal
        });

        const result = await response.json();

        if (result.status === 'success') {
            showStatus(`${userName} さん、${actionText}の打刻が完了しました！`, 'success');
            setCachedStatus(userId, type === 'in' ? 'in' : 'out');
            userSelect.value = '';
        } else {
            throw new Error(result.message || 'サーバーエラーが発生しました');
        }

    } catch (error) {
        console.error('Error:', error);
        keepSelection = true;
        setCachedStatus(userId, null); // 控えは信用せず、記録先に確かめ直す
        if (error.name === 'AbortError') {
            showStatus(`通信に時間がかかっています。${actionText}が記録されたか分からないので、名前の下の表示を確かめてからやり直してください。`, 'error');
        } else if (error instanceof TypeError || error instanceof SyntaxError) {
            showStatus(`通信できませんでした。${actionText}は記録されていない可能性があります。名前の下の表示を確かめてからやり直してください。`, 'error');
        } else {
            showStatus(`エラー: ${error.message}`, 'error');
        }
    } finally {
        clearTimeout(timeoutId);
        overlay.classList.add('hidden');
        submitting = false;
        if (!keepSelection) userSelect.value = '';
        handleUserChange(); // 失敗したときは、選んだ人のいまの状況を取り直して表示する
    }
}

// --- UI操作 ---
function showStatus(message, type) {
    const statusEl = document.getElementById('status-message');
    if (!statusEl) return;
    statusEl.textContent = message;
    statusEl.className = `status-message status-${type} show`;

    if (statusTimeoutTimer) clearTimeout(statusTimeoutTimer);
    // エラーは読む時間が要るので長めに出す
    statusTimeoutTimer = setTimeout(() => {
        statusEl.classList.remove('show');
    }, type === 'error' ? 10000 : 5000);
}
