// js/database/syncMeta.js
// Tracks per-record timestamps, deletion tombstones, and local dirty flags for multi-device sync

const GLOBAL_META_KEY = 'myplanner_sync_global_meta';
const ACTIVE_USER_KEY = 'myplanner_active_user_id';

export const SAMPLE_TS = 0;
export const LEGACY_TS = 1000;

const mutationListeners = new Set();

function resolveUserId(userId = null) {
    return userId || localStorage.getItem(ACTIVE_USER_KEY) || 'user_default';
}

export function createEmptyUserSyncMeta() {
    return {
        dirty: false,
        journalUpdatedAt: {},
        eventsUpdatedAt: {},
        deletedEvents: {},
        todosUpdatedAt: {},
        deletedTodos: {},
        habitsInitialized: false,
        habitsMetaUpdatedAt: {},
        habitDaysUpdatedAt: {},
        deletedHabits: {},
        sleepDayUpdatedAt: {}
    };
}

export function getGlobalSyncMeta() {
    try {
        const raw = localStorage.getItem(GLOBAL_META_KEY);
        if (raw) {
            const parsed = JSON.parse(raw);
            return {
                dirty: Boolean(parsed.dirty),
                usersUpdatedAt: parsed.usersUpdatedAt || {},
                deletedUsers: parsed.deletedUsers || {},
                firstDayOfWeekUpdatedAt: Number(parsed.firstDayOfWeekUpdatedAt) || 0
            };
        }
    } catch { /* ignore */ }
    return {
        dirty: false,
        usersUpdatedAt: {},
        deletedUsers: {},
        firstDayOfWeekUpdatedAt: 0
    };
}

export function saveGlobalSyncMeta(meta) {
    localStorage.setItem(GLOBAL_META_KEY, JSON.stringify(meta));
}

export function getUserSyncMeta(userId = null) {
    const uid = resolveUserId(userId);
    const key = `myplanner_${uid}_sync_meta`;
    try {
        const raw = localStorage.getItem(key);
        if (raw) {
            const parsed = JSON.parse(raw);
            return {
                ...createEmptyUserSyncMeta(),
                ...parsed
            };
        }
    } catch { /* ignore */ }
    return null;
}

export function saveUserSyncMeta(meta, userId = null) {
    const uid = resolveUserId(userId);
    const key = `myplanner_${uid}_sync_meta`;
    localStorage.setItem(key, JSON.stringify(meta));
}

export function deleteUserSyncMeta(userId) {
    localStorage.removeItem(`myplanner_${userId}_sync_meta`);
}

// Backfill baseline timestamps for data created before sync tracking existed
export function ensureUserSyncMeta(userId = null) {
    const uid = resolveUserId(userId);
    const existing = getUserSyncMeta(uid);
    if (existing) return existing;

    const meta = createEmptyUserSyncMeta();

    const readJson = (collection, fallback) => {
        try {
            const raw = localStorage.getItem(`myplanner_${uid}_${collection}`);
            return raw ? JSON.parse(raw) : fallback;
        } catch {
            return fallback;
        }
    };

    const journal = readJson('journal_entries', {});
    if (journal && typeof journal === 'object') {
        Object.keys(journal).forEach(dateKey => {
            if (journal[dateKey] && String(journal[dateKey]).trim() !== '') {
                meta.journalUpdatedAt[dateKey] = LEGACY_TS;
            }
        });
    }

    const events = readJson('schedule_events', []);
    if (Array.isArray(events)) {
        events.forEach(evt => {
            if (evt && evt.id) {
                meta.eventsUpdatedAt[evt.id] = LEGACY_TS;
            }
        });
    }

    const todos = readJson('schedule_todos', []);
    if (Array.isArray(todos)) {
        todos.forEach(todo => {
            if (todo && todo.id) {
                meta.todosUpdatedAt[todo.id] = LEGACY_TS;
            }
        });
    }

    const habits = readJson('habits_data', []);
    if (Array.isArray(habits) && habits.length > 0) {
        meta.habitsInitialized = true;
        habits.forEach(h => {
            if (!h || !h.id) return;
            meta.habitsMetaUpdatedAt[h.id] = LEGACY_TS;
            if (h.monthData && typeof h.monthData === 'object') {
                meta.habitDaysUpdatedAt[h.id] = {};
                Object.keys(h.monthData).forEach(monthKey => {
                    const days = h.monthData[monthKey];
                    if (days && typeof days === 'object') {
                        meta.habitDaysUpdatedAt[h.id][monthKey] = {};
                        Object.keys(days).forEach(day => {
                            meta.habitDaysUpdatedAt[h.id][monthKey][day] = LEGACY_TS;
                        });
                    }
                });
            }
        });
    }

    const sleep = readJson('sleep_data', {});
    if (sleep && typeof sleep === 'object') {
        Object.keys(sleep).forEach(weekKey => {
            const week = sleep[weekKey];
            if (Array.isArray(week)) {
                meta.sleepDayUpdatedAt[weekKey] = week.map(d =>
                    (d && (d.hours > 0 || d.quality > 0)) ? LEGACY_TS : SAMPLE_TS
                );
            }
        });
    }

    saveUserSyncMeta(meta, uid);
    return meta;
}

export function subscribeLocalMutation(listener) {
    mutationListeners.add(listener);
    return () => mutationListeners.delete(listener);
}

export function notifyLocalMutation() {
    mutationListeners.forEach(listener => {
        try {
            listener();
        } catch (err) {
            console.error('Error in local mutation listener:', err);
        }
    });
}

export function markGlobalDirty(isDirty = true) {
    const meta = getGlobalSyncMeta();
    meta.dirty = isDirty;
    saveGlobalSyncMeta(meta);
    if (isDirty) notifyLocalMutation();
}

export function markUserDirty(userId = null, isDirty = true) {
    const uid = resolveUserId(userId);
    const meta = ensureUserSyncMeta(uid);
    meta.dirty = isDirty;
    saveUserSyncMeta(meta, uid);
    if (isDirty) notifyLocalMutation();
}

// ----------------- SPECIFIC RECORD HELPERS -----------------

export function recordUserUpsert(userId, ts = Date.now()) {
    const meta = getGlobalSyncMeta();
    meta.usersUpdatedAt[userId] = ts;
    if (meta.deletedUsers[userId]) {
        delete meta.deletedUsers[userId];
    }
    if (ts > SAMPLE_TS) {
        meta.dirty = true;
    }
    saveGlobalSyncMeta(meta);
    if (ts > SAMPLE_TS) notifyLocalMutation();
}

export function recordUserDelete(userId, ts = Date.now()) {
    const meta = getGlobalSyncMeta();
    meta.deletedUsers[userId] = ts;
    meta.dirty = true;
    saveGlobalSyncMeta(meta);
    notifyLocalMutation();
}

export function recordFirstDayPreferenceChange(ts = Date.now()) {
    const meta = getGlobalSyncMeta();
    meta.firstDayOfWeekUpdatedAt = ts;
    meta.dirty = true;
    saveGlobalSyncMeta(meta);
    notifyLocalMutation();
}

export function recordJournalSave(dateKey, userId = null, ts = Date.now()) {
    const uid = resolveUserId(userId);
    const meta = ensureUserSyncMeta(uid);
    meta.journalUpdatedAt[dateKey] = ts;
    meta.dirty = true;
    saveUserSyncMeta(meta, uid);
    notifyLocalMutation();
}

export function recordEventSave(eventId, userId = null, ts = Date.now()) {
    const uid = resolveUserId(userId);
    const meta = ensureUserSyncMeta(uid);
    meta.eventsUpdatedAt[eventId] = ts;
    if (meta.deletedEvents[eventId]) {
        delete meta.deletedEvents[eventId];
    }
    if (ts > SAMPLE_TS) meta.dirty = true;
    saveUserSyncMeta(meta, uid);
    if (ts > SAMPLE_TS) notifyLocalMutation();
}

export function recordEventDelete(eventId, userId = null, ts = Date.now()) {
    const uid = resolveUserId(userId);
    const meta = ensureUserSyncMeta(uid);
    meta.deletedEvents[eventId] = ts;
    meta.dirty = true;
    saveUserSyncMeta(meta, uid);
    notifyLocalMutation();
}

export function recordToDoSave(todoId, userId = null, ts = Date.now()) {
    const uid = resolveUserId(userId);
    const meta = ensureUserSyncMeta(uid);
    meta.todosUpdatedAt[todoId] = ts;
    if (meta.deletedTodos[todoId]) {
        delete meta.deletedTodos[todoId];
    }
    if (ts > SAMPLE_TS) meta.dirty = true;
    saveUserSyncMeta(meta, uid);
    if (ts > SAMPLE_TS) notifyLocalMutation();
}

export function recordToDoDelete(todoId, userId = null, ts = Date.now()) {
    const uid = resolveUserId(userId);
    const meta = ensureUserSyncMeta(uid);
    meta.deletedTodos[todoId] = ts;
    meta.dirty = true;
    saveUserSyncMeta(meta, uid);
    notifyLocalMutation();
}

export function recordHabitsSeeded(habitIds, userId = null) {
    const uid = resolveUserId(userId);
    const meta = ensureUserSyncMeta(uid);
    meta.habitsInitialized = true;
    habitIds.forEach(id => {
        if (meta.habitsMetaUpdatedAt[id] === undefined) {
            meta.habitsMetaUpdatedAt[id] = SAMPLE_TS;
        }
    });
    saveUserSyncMeta(meta, uid);
}

export function recordHabitMetaSave(habitId, userId = null, ts = Date.now()) {
    const uid = resolveUserId(userId);
    const meta = ensureUserSyncMeta(uid);
    meta.habitsInitialized = true;
    meta.habitsMetaUpdatedAt[habitId] = ts;
    if (meta.deletedHabits[habitId]) {
        delete meta.deletedHabits[habitId];
    }
    meta.dirty = true;
    saveUserSyncMeta(meta, uid);
    notifyLocalMutation();
}

export function recordHabitDelete(habitId, userId = null, ts = Date.now()) {
    const uid = resolveUserId(userId);
    const meta = ensureUserSyncMeta(uid);
    meta.habitsInitialized = true;
    meta.deletedHabits[habitId] = ts;
    meta.dirty = true;
    saveUserSyncMeta(meta, uid);
    notifyLocalMutation();
}

export function recordHabitDayChange(habitId, year, month, day, userId = null, ts = Date.now()) {
    const uid = resolveUserId(userId);
    const meta = ensureUserSyncMeta(uid);
    const monthKey = `${year}-${month}`;
    meta.habitsInitialized = true;
    if (!meta.habitDaysUpdatedAt[habitId]) meta.habitDaysUpdatedAt[habitId] = {};
    if (!meta.habitDaysUpdatedAt[habitId][monthKey]) meta.habitDaysUpdatedAt[habitId][monthKey] = {};
    meta.habitDaysUpdatedAt[habitId][monthKey][String(day)] = ts;
    meta.dirty = true;
    saveUserSyncMeta(meta, uid);
    notifyLocalMutation();
}

export function recordSleepWeekChange(weekKey, prevWeekData, nextWeekData, userId = null, ts = Date.now()) {
    const uid = resolveUserId(userId);
    const meta = ensureUserSyncMeta(uid);
    const prevTimestamps = Array.isArray(meta.sleepDayUpdatedAt[weekKey]) && meta.sleepDayUpdatedAt[weekKey].length === 7
        ? [...meta.sleepDayUpdatedAt[weekKey]]
        : [0, 0, 0, 0, 0, 0, 0];

    let anyChanged = false;
    for (let i = 0; i < 7; i++) {
        const prev = prevWeekData?.[i] || { hours: 0, quality: 0 };
        const next = nextWeekData?.[i] || { hours: 0, quality: 0 };
        if (prev.hours !== next.hours || prev.quality !== next.quality) {
            prevTimestamps[i] = ts;
            anyChanged = true;
        }
    }

    if (anyChanged) {
        meta.sleepDayUpdatedAt[weekKey] = prevTimestamps;
        meta.dirty = true;
        saveUserSyncMeta(meta, uid);
        notifyLocalMutation();
    }
}
