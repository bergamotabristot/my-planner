// js/database/sync.js
// GitHub Gist Multi-Device Sync Engine: auto-discovery, two-way per-record merge, offline queue

import {
    getUsers,
    saveUsers,
    getActiveUserId,
    getActiveUser,
    setActiveUser,
    getUserItem,
    setUserItem,
    notifyUserChange,
    notifyDataSync
} from './database.js';
import {
    SAMPLE_TS,
    getGlobalSyncMeta,
    saveGlobalSyncMeta,
    ensureUserSyncMeta,
    saveUserSyncMeta,
    deleteUserSyncMeta,
    subscribeLocalMutation
} from './syncMeta.js';

const SYNC_CONFIG_KEY = 'myplanner_github_sync_config';
const FIRST_DAY_KEY = 'myplanner_first_day_of_week';
const GITHUB_API_BASE = 'https://api.github.com';
const GIST_FILENAME = 'my-planner-sync.json';
const GIST_DESCRIPTION = 'My Day Planner Sync Data (Private)';

const syncStatusListeners = new Set();

let isInitialized = false;
let isSyncing = false;
let pendingSync = false;
let debounceTimer = null;
let periodicTimer = null;

let runtimeStatus = {
    state: 'idle', // 'idle' | 'syncing' | 'synced' | 'offline' | 'error'
    error: null
};

// ----------------- CONFIG & STATUS -----------------

function generateDeviceId() {
    return `dev_${Date.now().toString(36)}_${Math.random().toString(36).substring(2, 8)}`;
}

export function getSyncConfig() {
    try {
        const raw = localStorage.getItem(SYNC_CONFIG_KEY);
        if (raw) {
            const parsed = JSON.parse(raw);
            return {
                token: parsed.token || '',
                gistId: parsed.gistId || '',
                username: parsed.username || '',
                avatarUrl: parsed.avatarUrl || '',
                autoSync: parsed.autoSync !== false,
                deviceId: parsed.deviceId || generateDeviceId(),
                lastSyncAt: Number(parsed.lastSyncAt) || 0,
                lastRemoteUpdatedAt: parsed.lastRemoteUpdatedAt || '',
                lastEtag: parsed.lastEtag || ''
            };
        }
    } catch { /* ignore */ }
    const fresh = {
        token: '',
        gistId: '',
        username: '',
        avatarUrl: '',
        autoSync: true,
        deviceId: generateDeviceId(),
        lastSyncAt: 0,
        lastRemoteUpdatedAt: '',
        lastEtag: ''
    };
    localStorage.setItem(SYNC_CONFIG_KEY, JSON.stringify(fresh));
    return fresh;
}

export function saveSyncConfig(partial) {
    const current = getSyncConfig();
    const next = { ...current, ...partial };
    localStorage.setItem(SYNC_CONFIG_KEY, JSON.stringify(next));
    return next;
}

export function isSyncConfigured() {
    const cfg = getSyncConfig();
    return Boolean(cfg.token && cfg.gistId);
}

export function hasPendingLocalChanges() {
    if (getGlobalSyncMeta().dirty) return true;
    const users = getUsers();
    return users.some(u => ensureUserSyncMeta(u.id).dirty);
}

export function getSyncStatus() {
    const cfg = getSyncConfig();
    return {
        configured: Boolean(cfg.token && cfg.gistId),
        hasToken: Boolean(cfg.token),
        username: cfg.username,
        avatarUrl: cfg.avatarUrl,
        gistId: cfg.gistId,
        autoSync: cfg.autoSync,
        lastSyncAt: cfg.lastSyncAt,
        hasPendingChanges: hasPendingLocalChanges(),
        online: typeof navigator !== 'undefined' ? navigator.onLine : true,
        state: runtimeStatus.state,
        error: runtimeStatus.error
    };
}

export function subscribeSyncStatus(listener) {
    syncStatusListeners.add(listener);
    return () => syncStatusListeners.delete(listener);
}

function setRuntimeStatus(state, error = null) {
    runtimeStatus = { state, error };
    const status = getSyncStatus();
    syncStatusListeners.forEach(listener => {
        try {
            listener(status);
        } catch (err) {
            console.error('Error in sync status listener:', err);
        }
    });
}

// ----------------- GITHUB API HELPERS -----------------

function buildHeaders(token, extra = {}) {
    return {
        'Accept': 'application/vnd.github+json',
        'Authorization': `Bearer ${token}`,
        'X-GitHub-Api-Version': '2022-11-28',
        ...extra
    };
}

async function parseGitHubError(res) {
    let message = `GitHub API error (${res.status})`;
    try {
        const data = await res.json();
        if (data?.message) message = data.message;
    } catch { /* ignore */ }

    if (res.status === 401) {
        return 'Invalid or expired GitHub token. Please check your token.';
    }
    if (res.status === 403) {
        return `GitHub permission or rate-limit error: ${message}. Ensure your token has Gists read & write access.`;
    }
    if (res.status === 404) {
        return 'Sync Gist not found or token lacks access.';
    }
    return message;
}

async function fetchAuthenticatedUser(token) {
    const res = await fetch(`${GITHUB_API_BASE}/user`, {
        method: 'GET',
        headers: buildHeaders(token),
        cache: 'no-store'
    });
    if (!res.ok) {
        throw new Error(await parseGitHubError(res));
    }
    return res.json();
}

async function findExistingSyncGist(token) {
    // Check first 100 gists (covers normal accounts cleanly)
    const res = await fetch(`${GITHUB_API_BASE}/gists?per_page=100`, {
        method: 'GET',
        headers: buildHeaders(token),
        cache: 'no-store'
    });
    if (!res.ok) {
        throw new Error(await parseGitHubError(res));
    }
    const gists = await res.json();
    if (!Array.isArray(gists)) return null;

    // Prefer exact filename match
    const match = gists.find(g => g.files && Object.prototype.hasOwnProperty.call(g.files, GIST_FILENAME));
    return match || null;
}

async function createSyncGist(token, initialSnapshot) {
    const res = await fetch(`${GITHUB_API_BASE}/gists`, {
        method: 'POST',
        headers: buildHeaders(token, { 'Content-Type': 'application/json' }),
        cache: 'no-store',
        body: JSON.stringify({
            description: GIST_DESCRIPTION,
            public: false,
            files: {
                [GIST_FILENAME]: {
                    content: JSON.stringify(initialSnapshot, null, 2)
                }
            }
        })
    });
    if (!res.ok) {
        throw new Error(await parseGitHubError(res));
    }
    return res.json();
}

async function fetchGistById(token, gistId, etag = '') {
    const headers = buildHeaders(token);
    if (etag) {
        headers['If-None-Match'] = etag;
    }
    const res = await fetch(`${GITHUB_API_BASE}/gists/${encodeURIComponent(gistId)}`, {
        method: 'GET',
        headers,
        cache: 'no-store'
    });
    if (res.status === 304) {
        return { notModified: true, etag };
    }
    if (!res.ok) {
        throw new Error(await parseGitHubError(res));
    }
    const nextEtag = res.headers.get('ETag') || '';
    const gist = await res.json();
    return { notModified: false, gist, etag: nextEtag };
}

async function readGistPayload(token, gist) {
    const file = gist?.files?.[GIST_FILENAME];
    if (!file) return null;

    let rawText = file.content || '';
    if (file.truncated && file.raw_url) {
        const rawRes = await fetch(file.raw_url, {
            method: 'GET',
            headers: buildHeaders(token),
            cache: 'no-store'
        });
        if (rawRes.ok) {
            rawText = await rawRes.text();
        }
    }

    if (!rawText || !rawText.trim()) return null;
    try {
        const parsed = JSON.parse(rawText);
        if (parsed && typeof parsed === 'object' && parsed.schemaVersion) {
            return parsed;
        }
        return null;
    } catch {
        return null;
    }
}

async function patchSyncGist(token, gistId, snapshot) {
    const res = await fetch(`${GITHUB_API_BASE}/gists/${encodeURIComponent(gistId)}`, {
        method: 'PATCH',
        headers: buildHeaders(token, { 'Content-Type': 'application/json' }),
        cache: 'no-store',
        body: JSON.stringify({
            description: GIST_DESCRIPTION,
            files: {
                [GIST_FILENAME]: {
                    content: JSON.stringify(snapshot, null, 2)
                }
            }
        })
    });
    if (!res.ok) {
        throw new Error(await parseGitHubError(res));
    }
    const nextEtag = res.headers.get('ETag') || '';
    const gist = await res.json();
    return { gist, etag: nextEtag };
}

// ----------------- SNAPSHOT EXPORT / APPLY / MERGE -----------------

function createDefaultWeekSleep() {
    return [
        { hours: 0, quality: 0 },
        { hours: 0, quality: 0 },
        { hours: 0, quality: 0 },
        { hours: 0, quality: 0 },
        { hours: 0, quality: 0 },
        { hours: 0, quality: 0 },
        { hours: 0, quality: 0 }
    ];
}

export function exportSyncSnapshot() {
    const cfg = getSyncConfig();
    const globalMeta = getGlobalSyncMeta();
    const users = getUsers();

    const profiles = {};
    const serializedUsers = users.map(u => {
        const meta = ensureUserSyncMeta(u.id);
        const journalEntries = getUserItem('journal_entries', {}, u.id) || {};
        const events = getUserItem('schedule_events', [], u.id) || [];
        const todos = getUserItem('schedule_todos', [], u.id) || [];
        const habits = getUserItem('habits_data', [], u.id) || [];
        const sleepData = getUserItem('sleep_data', {}, u.id) || {};

        profiles[u.id] = {
            journal: {
                entries: journalEntries,
                updatedAt: meta.journalUpdatedAt || {}
            },
            events: {
                items: Array.isArray(events) ? events : [],
                updatedAt: meta.eventsUpdatedAt || {},
                deleted: meta.deletedEvents || {}
            },
            todos: {
                items: Array.isArray(todos) ? todos : [],
                updatedAt: meta.todosUpdatedAt || {},
                deleted: meta.deletedTodos || {}
            },
            habits: {
                initialized: Boolean(meta.habitsInitialized),
                items: Array.isArray(habits) ? habits : [],
                metaUpdatedAt: meta.habitsMetaUpdatedAt || {},
                dayUpdatedAt: meta.habitDaysUpdatedAt || {},
                deleted: meta.deletedHabits || {}
            },
            sleep: {
                data: sleepData,
                dayUpdatedAt: meta.sleepDayUpdatedAt || {}
            }
        };

        return {
            ...u,
            updatedAt: globalMeta.usersUpdatedAt[u.id] ?? SAMPLE_TS
        };
    });

    return {
        schemaVersion: 1,
        updatedAt: Date.now(),
        lastDeviceId: cfg.deviceId,
        preferences: {
            firstDayOfWeek: {
                value: localStorage.getItem(FIRST_DAY_KEY) || 'monday',
                updatedAt: globalMeta.firstDayOfWeekUpdatedAt || SAMPLE_TS
            }
        },
        users: serializedUsers,
        deletedUsers: globalMeta.deletedUsers || {},
        profiles
    };
}

function mergeDeletedMaps(mapA = {}, mapB = {}) {
    const result = { ...mapA };
    Object.keys(mapB).forEach(key => {
        const tsA = Number(result[key]) || 0;
        const tsB = Number(mapB[key]) || 0;
        result[key] = Math.max(tsA, tsB);
    });
    return result;
}

function mergeIdCollection(localBucket = {}, remoteBucket = {}) {
    const localItems = Array.isArray(localBucket.items) ? localBucket.items : [];
    const remoteItems = Array.isArray(remoteBucket.items) ? remoteBucket.items : [];
    const localUpdated = localBucket.updatedAt || {};
    const remoteUpdated = remoteBucket.updatedAt || {};
    const deleted = mergeDeletedMaps(localBucket.deleted, remoteBucket.deleted);

    const byId = new Map();

    localItems.forEach(item => {
        if (!item?.id) return;
        byId.set(item.id, {
            item,
            ts: Number(localUpdated[item.id]) || 0,
            source: 'local'
        });
    });

    remoteItems.forEach(item => {
        if (!item?.id) return;
        const rTs = Number(remoteUpdated[item.id]) || 0;
        const existing = byId.get(item.id);
        if (!existing || rTs > existing.ts) {
            byId.set(item.id, {
                item,
                ts: rTs,
                source: 'remote'
            });
        }
    });

    const mergedItems = [];
    const mergedUpdated = {};

    byId.forEach(({ item, ts }, id) => {
        const delTs = Number(deleted[id]) || 0;
        if (delTs > 0 && delTs >= ts) {
            return; // Deleted more recently than last edit
        }
        mergedItems.push(item);
        mergedUpdated[id] = ts;
    });

    return {
        items: mergedItems,
        updatedAt: mergedUpdated,
        deleted
    };
}

function mergeJournalBucket(localJ = {}, remoteJ = {}) {
    const lEntries = localJ.entries || {};
    const rEntries = remoteJ.entries || {};
    const lUpdated = localJ.updatedAt || {};
    const rUpdated = remoteJ.updatedAt || {};

    const allKeys = new Set([
        ...Object.keys(lEntries),
        ...Object.keys(rEntries),
        ...Object.keys(lUpdated),
        ...Object.keys(rUpdated)
    ]);

    const entries = {};
    const updatedAt = {};

    allKeys.forEach(dateKey => {
        const lHas = Object.prototype.hasOwnProperty.call(lEntries, dateKey);
        const rHas = Object.prototype.hasOwnProperty.call(rEntries, dateKey);
        const lTs = Number(lUpdated[dateKey]) || (lHas ? 1 : 0);
        const rTs = Number(rUpdated[dateKey]) || (rHas ? 1 : 0);

        let chosenVal = '';
        let chosenTs = 0;

        if (rTs > lTs) {
            chosenVal = rHas ? rEntries[dateKey] : '';
            chosenTs = rTs;
        } else if (lTs > rTs) {
            chosenVal = lHas ? lEntries[dateKey] : '';
            chosenTs = lTs;
        } else {
            chosenVal = lHas ? lEntries[dateKey] : (rHas ? rEntries[dateKey] : '');
            chosenTs = lTs;
        }

        if (chosenVal && String(chosenVal).trim() !== '') {
            entries[dateKey] = chosenVal;
        }
        if (chosenTs > 0) {
            updatedAt[dateKey] = chosenTs;
        }
    });

    return { entries, updatedAt };
}

function mergeHabitsBucket(localH = {}, remoteH = {}) {
    const lItems = Array.isArray(localH.items) ? localH.items : [];
    const rItems = Array.isArray(remoteH.items) ? remoteH.items : [];
    const lMeta = localH.metaUpdatedAt || {};
    const rMeta = remoteH.metaUpdatedAt || {};
    const lDays = localH.dayUpdatedAt || {};
    const rDays = remoteH.dayUpdatedAt || {};
    const deleted = mergeDeletedMaps(localH.deleted, remoteH.deleted);

    const lMap = new Map(lItems.filter(h => h?.id).map(h => [h.id, h]));
    const rMap = new Map(rItems.filter(h => h?.id).map(h => [h.id, h]));
    const allIds = new Set([...lMap.keys(), ...rMap.keys()]);

    const mergedItems = [];
    const mergedMeta = {};
    const mergedDays = {};

    allIds.forEach(id => {
        const lh = lMap.get(id);
        const rh = rMap.get(id);
        const lTs = Number(lMeta[id]) || 0;
        const rTs = Number(rMeta[id]) || 0;
        const winningMetaTs = Math.max(lTs, rTs);
        const delTs = Number(deleted[id]) || 0;

        if (delTs > 0 && delTs >= winningMetaTs) {
            return; // Habit deleted
        }

        const primary = (rTs > lTs && rh) ? rh : (lh || rh);
        const mergedMonthData = {};
        const mergedHabitDayTs = {};

        const lMonthData = lh?.monthData || {};
        const rMonthData = rh?.monthData || {};
        const lHabitDayTs = lDays[id] || {};
        const rHabitDayTs = rDays[id] || {};

        const allMonths = new Set([
            ...Object.keys(lMonthData),
            ...Object.keys(rMonthData),
            ...Object.keys(lHabitDayTs),
            ...Object.keys(rHabitDayTs)
        ]);

        allMonths.forEach(monthKey => {
            const lM = lMonthData[monthKey] || {};
            const rM = rMonthData[monthKey] || {};
            const lMTs = lHabitDayTs[monthKey] || {};
            const rMTs = rHabitDayTs[monthKey] || {};

            const allDays = new Set([
                ...Object.keys(lM),
                ...Object.keys(rM),
                ...Object.keys(lMTs),
                ...Object.keys(rMTs)
            ]);

            allDays.forEach(dayKey => {
                const lVal = lM[dayKey];
                const rVal = rM[dayKey];
                const lDTs = Number(lMTs[dayKey]) || (lVal ? lTs : 0);
                const rDTs = Number(rMTs[dayKey]) || (rVal ? rTs : 0);

                let winVal;
                let winTs;
                if (rDTs > lDTs) {
                    winVal = rVal;
                    winTs = rDTs;
                } else if (lDTs > rDTs) {
                    winVal = lVal;
                    winTs = lDTs;
                } else {
                    winVal = lVal ?? rVal;
                    winTs = lDTs;
                }

                if (winVal === true || winVal === 'dash') {
                    if (!mergedMonthData[monthKey]) mergedMonthData[monthKey] = {};
                    mergedMonthData[monthKey][dayKey] = winVal;
                }
                if (winTs > 0) {
                    if (!mergedHabitDayTs[monthKey]) mergedHabitDayTs[monthKey] = {};
                    mergedHabitDayTs[monthKey][dayKey] = winTs;
                }
            });
        });

        mergedItems.push({
            id: primary.id,
            name: primary.name || '',
            skipDays: Array.isArray(primary.skipDays) ? primary.skipDays : [],
            monthData: mergedMonthData
        });
        mergedMeta[id] = winningMetaTs;
        if (Object.keys(mergedHabitDayTs).length > 0) {
            mergedDays[id] = mergedHabitDayTs;
        }
    });

    return {
        initialized: Boolean(localH.initialized || remoteH.initialized),
        items: mergedItems,
        metaUpdatedAt: mergedMeta,
        dayUpdatedAt: mergedDays,
        deleted
    };
}

function mergeSleepBucket(localS = {}, remoteS = {}) {
    const lData = localS.data || {};
    const rData = remoteS.data || {};
    const lTsMap = localS.dayUpdatedAt || {};
    const rTsMap = remoteS.dayUpdatedAt || {};

    const allWeeks = new Set([
        ...Object.keys(lData),
        ...Object.keys(rData),
        ...Object.keys(lTsMap),
        ...Object.keys(rTsMap)
    ]);

    const mergedData = {};
    const mergedTsMap = {};

    allWeeks.forEach(weekKey => {
        const lWeek = Array.isArray(lData[weekKey]) && lData[weekKey].length === 7
            ? lData[weekKey]
            : createDefaultWeekSleep();
        const rWeek = Array.isArray(rData[weekKey]) && rData[weekKey].length === 7
            ? rData[weekKey]
            : createDefaultWeekSleep();
        const lTsArr = Array.isArray(lTsMap[weekKey]) && lTsMap[weekKey].length === 7
            ? lTsMap[weekKey]
            : [0, 0, 0, 0, 0, 0, 0];
        const rTsArr = Array.isArray(rTsMap[weekKey]) && rTsMap[weekKey].length === 7
            ? rTsMap[weekKey]
            : [0, 0, 0, 0, 0, 0, 0];

        const outWeek = [];
        const outTs = [];
        let hasNonZero = false;

        for (let i = 0; i < 7; i++) {
            const lDay = lWeek[i] || { hours: 0, quality: 0 };
            const rDay = rWeek[i] || { hours: 0, quality: 0 };
            const lTs = Number(lTsArr[i]) || ((lDay.hours > 0 || lDay.quality > 0) ? 1 : 0);
            const rTs = Number(rTsArr[i]) || ((rDay.hours > 0 || rDay.quality > 0) ? 1 : 0);

            const winner = rTs > lTs ? rDay : lDay;
            const winTs = Math.max(lTs, rTs);

            outWeek.push({
                hours: Number(winner.hours) || 0,
                quality: Number(winner.quality) || 0
            });
            outTs.push(winTs);

            if (winner.hours > 0 || winner.quality > 0 || winTs > 0) {
                hasNonZero = true;
            }
        }

        if (hasNonZero) {
            mergedData[weekKey] = outWeek;
            mergedTsMap[weekKey] = outTs;
        }
    });

    return {
        data: mergedData,
        dayUpdatedAt: mergedTsMap
    };
}

export function mergeSnapshots(local, remote) {
    if (!remote || !remote.schemaVersion) {
        return local;
    }

    // 1. Preferences
    const lFirst = local.preferences?.firstDayOfWeek || { value: 'monday', updatedAt: 0 };
    const rFirst = remote.preferences?.firstDayOfWeek || { value: 'monday', updatedAt: 0 };
    const mergedFirstDay = (Number(rFirst.updatedAt) || 0) > (Number(lFirst.updatedAt) || 0)
        ? rFirst
        : lFirst;

    // 2. Users & Deleted Users
    const deletedUsers = mergeDeletedMaps(local.deletedUsers, remote.deletedUsers);
    const userMap = new Map();

    (local.users || []).forEach(u => {
        if (!u?.id) return;
        userMap.set(u.id, { ...u, updatedAt: Number(u.updatedAt) || 0 });
    });

    (remote.users || []).forEach(u => {
        if (!u?.id) return;
        const rTs = Number(u.updatedAt) || 0;
        const existing = userMap.get(u.id);
        if (!existing || rTs > existing.updatedAt) {
            userMap.set(u.id, { ...u, updatedAt: rTs });
        }
    });

    const mergedUsers = [];
    userMap.forEach((u, id) => {
        const delTs = Number(deletedUsers[id]) || 0;
        if (!u.isDefault && delTs > 0 && delTs >= u.updatedAt) {
            return;
        }
        mergedUsers.push(u);
    });

    // Guarantee at least one user exists
    if (mergedUsers.length === 0 && (local.users?.length > 0)) {
        mergedUsers.push(local.users[0]);
    }

    // 3. Profiles
    const mergedProfiles = {};
    mergedUsers.forEach(u => {
        const lp = local.profiles?.[u.id] || {};
        const rp = remote.profiles?.[u.id] || {};
        mergedProfiles[u.id] = {
            journal: mergeJournalBucket(lp.journal, rp.journal),
            events: mergeIdCollection(lp.events, rp.events),
            todos: mergeIdCollection(lp.todos, rp.todos),
            habits: mergeHabitsBucket(lp.habits, rp.habits),
            sleep: mergeSleepBucket(lp.sleep, rp.sleep)
        };
    });

    return {
        schemaVersion: 1,
        updatedAt: Date.now(),
        lastDeviceId: local.lastDeviceId,
        preferences: {
            firstDayOfWeek: mergedFirstDay
        },
        users: mergedUsers,
        deletedUsers,
        profiles: mergedProfiles
    };
}

// Compare meaningful snapshot content (ignoring updatedAt / lastDeviceId noise)
function snapshotContentSignature(snap) {
    if (!snap) return '';
    return JSON.stringify({
        preferences: snap.preferences,
        users: snap.users,
        deletedUsers: snap.deletedUsers,
        profiles: snap.profiles
    });
}

function applySnapshotToLocal(snapshot, { clearDirty = true } = {}) {
    const prevActiveId = getActiveUserId();
    const prevUsersSig = JSON.stringify(getUsers());
    const prevFirstDay = localStorage.getItem(FIRST_DAY_KEY) || 'monday';

    // Remove deleted users locally
    const nextUserIds = new Set((snapshot.users || []).map(u => u.id));
    getUsers().forEach(existingUser => {
        if (!nextUserIds.has(existingUser.id)) {
            const prefix = `myplanner_${existingUser.id}_`;
            const keys = [];
            for (let i = 0; i < localStorage.length; i++) {
                const k = localStorage.key(i);
                if (k && k.startsWith(prefix)) keys.push(k);
            }
            keys.forEach(k => localStorage.removeItem(k));
            deleteUserSyncMeta(existingUser.id);
        }
    });

    // Save users list & global meta
    const cleanUsers = (snapshot.users || []).map(({ updatedAt, ...rest }) => rest);
    saveUsers(cleanUsers);

    const globalMeta = getGlobalSyncMeta();
    globalMeta.dirty = clearDirty ? false : globalMeta.dirty;
    globalMeta.deletedUsers = snapshot.deletedUsers || {};
    globalMeta.usersUpdatedAt = {};
    (snapshot.users || []).forEach(u => {
        globalMeta.usersUpdatedAt[u.id] = Number(u.updatedAt) || 0;
    });

    const firstPref = snapshot.preferences?.firstDayOfWeek;
    if (firstPref?.value) {
        localStorage.setItem(FIRST_DAY_KEY, firstPref.value);
        globalMeta.firstDayOfWeekUpdatedAt = Number(firstPref.updatedAt) || 0;
    }
    saveGlobalSyncMeta(globalMeta);

    // Save per-profile collections & meta
    cleanUsers.forEach(u => {
        const profile = snapshot.profiles?.[u.id] || {};
        setUserItem('journal_entries', profile.journal?.entries || {}, u.id);
        setUserItem('schedule_events', profile.events?.items || [], u.id);
        setUserItem('schedule_todos', profile.todos?.items || [], u.id);
        setUserItem('habits_data', profile.habits?.items || [], u.id);
        setUserItem('sleep_data', profile.sleep?.data || {}, u.id);

        saveUserSyncMeta({
            dirty: false,
            journalUpdatedAt: profile.journal?.updatedAt || {},
            eventsUpdatedAt: profile.events?.updatedAt || {},
            deletedEvents: profile.events?.deleted || {},
            todosUpdatedAt: profile.todos?.updatedAt || {},
            deletedTodos: profile.todos?.deleted || {},
            habitsInitialized: Boolean(profile.habits?.initialized),
            habitsMetaUpdatedAt: profile.habits?.metaUpdatedAt || {},
            habitDaysUpdatedAt: profile.habits?.dayUpdatedAt || {},
            deletedHabits: profile.habits?.deleted || {},
            sleepDayUpdatedAt: profile.sleep?.dayUpdatedAt || {}
        }, u.id);
    });

    // Ensure active user ID still exists
    if (!nextUserIds.has(prevActiveId) && cleanUsers.length > 0) {
        setActiveUser(cleanUsers[0].id);
        return;
    }

    const nextUsersSig = JSON.stringify(cleanUsers);
    const nextFirstDay = localStorage.getItem(FIRST_DAY_KEY) || 'monday';
    if (prevUsersSig !== nextUsersSig || prevFirstDay !== nextFirstDay) {
        notifyUserChange(getActiveUser());
    }
    notifyDataSync();
}

function clearDirtyFlags() {
    const globalMeta = getGlobalSyncMeta();
    if (globalMeta.dirty) {
        globalMeta.dirty = false;
        saveGlobalSyncMeta(globalMeta);
    }
    getUsers().forEach(u => {
        const meta = ensureUserSyncMeta(u.id);
        if (meta.dirty) {
            meta.dirty = false;
            saveUserSyncMeta(meta, u.id);
        }
    });
}

// ----------------- PUBLIC SYNC ACTIONS -----------------

export async function connectGitHubSync(tokenInput, optionalGistId = '') {
    const token = String(tokenInput || '').trim();
    const explicitGistId = String(optionalGistId || '').trim();

    if (!token) {
        throw new Error('Please paste your GitHub Personal Access Token.');
    }

    setRuntimeStatus('syncing', null);

    try {
        const user = await fetchAuthenticatedUser(token);

        let targetGist = null;
        if (explicitGistId) {
            const fetched = await fetchGistById(token, explicitGistId);
            targetGist = fetched.gist;
        } else {
            targetGist = await findExistingSyncGist(token);
        }

        if (!targetGist) {
            const initialSnap = exportSyncSnapshot();
            targetGist = await createSyncGist(token, initialSnap);
            clearDirtyFlags();
            saveSyncConfig({
                token,
                gistId: targetGist.id,
                username: user.login || '',
                avatarUrl: user.avatar_url || '',
                autoSync: true,
                lastSyncAt: Date.now(),
                lastRemoteUpdatedAt: targetGist.updated_at || '',
                lastEtag: ''
            });
            setRuntimeStatus('synced', null);
            return getSyncStatus();
        }

        saveSyncConfig({
            token,
            gistId: targetGist.id,
            username: user.login || '',
            avatarUrl: user.avatar_url || '',
            autoSync: true,
            lastEtag: ''
        });

        await syncNow({ bypassEtag: true });
        return getSyncStatus();
    } catch (err) {
        setRuntimeStatus('error', err.message || 'Connection failed');
        throw err;
    }
}

export function disconnectGitHubSync() {
    saveSyncConfig({
        token: '',
        gistId: '',
        username: '',
        avatarUrl: '',
        lastSyncAt: 0,
        lastRemoteUpdatedAt: '',
        lastEtag: ''
    });
    setRuntimeStatus('idle', null);
}

export function setAutoSyncEnabled(enabled) {
    saveSyncConfig({ autoSync: Boolean(enabled) });
    setRuntimeStatus(runtimeStatus.state, runtimeStatus.error);
}

export async function syncNow({ forceDirection = null, bypassEtag = false } = {}) {
    const cfg = getSyncConfig();
    if (!cfg.token || !cfg.gistId) {
        setRuntimeStatus('idle', null);
        return { synced: false, reason: 'not_configured' };
    }

    if (typeof navigator !== 'undefined' && !navigator.onLine) {
        setRuntimeStatus('offline', null);
        return { synced: false, reason: 'offline' };
    }

    if (isSyncing) {
        pendingSync = true;
        return { synced: false, reason: 'queued' };
    }

    isSyncing = true;
    setRuntimeStatus('syncing', null);

    try {
        const dirty = hasPendingLocalChanges();

        if (forceDirection === 'push') {
            const localSnap = exportSyncSnapshot();
            const { gist, etag } = await patchSyncGist(cfg.token, cfg.gistId, localSnap);
            clearDirtyFlags();
            saveSyncConfig({
                lastSyncAt: Date.now(),
                lastRemoteUpdatedAt: gist.updated_at || '',
                lastEtag: etag
            });
            setRuntimeStatus('synced', null);
            return { synced: true, pushed: true, pulled: false };
        }

        const etagToSend = (!dirty && !bypassEtag && forceDirection !== 'pull') ? cfg.lastEtag : '';
        const fetched = await fetchGistById(cfg.token, cfg.gistId, etagToSend);

        if (fetched.notModified && !dirty && forceDirection !== 'pull') {
            saveSyncConfig({ lastSyncAt: Date.now() });
            setRuntimeStatus('synced', null);
            return { synced: true, pushed: false, pulled: false, notModified: true };
        }

        const remoteSnap = await readGistPayload(cfg.token, fetched.gist);
        const latestLocal = exportSyncSnapshot();

        if (forceDirection === 'pull') {
            if (!remoteSnap) {
                throw new Error('Remote sync Gist is empty or invalid.');
            }
            applySnapshotToLocal(remoteSnap, { clearDirty: true });
            saveSyncConfig({
                lastSyncAt: Date.now(),
                lastRemoteUpdatedAt: fetched.gist.updated_at || '',
                lastEtag: fetched.etag
            });
            setRuntimeStatus('synced', null);
            return { synced: true, pushed: false, pulled: true };
        }

        // Standard two-way merge using freshest local state to avoid clobbering in-flight edits
        const merged = mergeSnapshots(latestLocal, remoteSnap);
        const localSig = snapshotContentSignature(latestLocal);
        const remoteSig = snapshotContentSignature(remoteSnap);
        const mergedSig = snapshotContentSignature(merged);

        let pulled = false;
        let pushed = false;
        let finalEtag = fetched.etag;
        let finalUpdatedAt = fetched.gist.updated_at || '';

        if (mergedSig !== localSig) {
            applySnapshotToLocal(merged, { clearDirty: false });
            pulled = true;
        }

        if (!remoteSnap || mergedSig !== remoteSig || hasPendingLocalChanges()) {
            const patched = await patchSyncGist(cfg.token, cfg.gistId, merged);
            finalEtag = patched.etag || finalEtag;
            finalUpdatedAt = patched.gist?.updated_at || finalUpdatedAt;
            pushed = true;
        }

        // Clear dirty flags only if no new local edit arrived while we were syncing
        if (!pendingSync) {
            clearDirtyFlags();
        }

        saveSyncConfig({
            lastSyncAt: Date.now(),
            lastRemoteUpdatedAt: finalUpdatedAt,
            lastEtag: finalEtag
        });

        setRuntimeStatus('synced', null);
        return { synced: true, pushed, pulled };
    } catch (err) {
        const isNetworkError = err instanceof TypeError || (typeof navigator !== 'undefined' && !navigator.onLine);
        setRuntimeStatus(isNetworkError ? 'offline' : 'error', isNetworkError ? null : (err.message || 'Sync failed'));
        return { synced: false, error: err.message };
    } finally {
        isSyncing = false;
        if (pendingSync) {
            pendingSync = false;
            scheduleSync(800);
        }
    }
}

export function scheduleSync(delayMs = 2500) {
    const cfg = getSyncConfig();
    if (!cfg.token || !cfg.gistId || !cfg.autoSync) return;

    if (typeof navigator !== 'undefined' && !navigator.onLine) {
        setRuntimeStatus('offline', null);
        return;
    }

    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
        debounceTimer = null;
        syncNow();
    }, delayMs);
}

export function initSync() {
    if (isInitialized) return;
    isInitialized = true;

    subscribeLocalMutation(() => {
        scheduleSync(2500);
    });

    window.addEventListener('online', () => {
        if (isSyncConfigured()) {
            syncNow();
        }
    });

    window.addEventListener('offline', () => {
        if (isSyncConfigured()) {
            setRuntimeStatus('offline', null);
        }
    });

    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible' && isSyncConfigured()) {
            const cfg = getSyncConfig();
            const elapsed = Date.now() - (cfg.lastSyncAt || 0);
            if (cfg.autoSync && (elapsed > 15000 || hasPendingLocalChanges())) {
                syncNow();
            }
        }
    });

    // Periodic background check every 60s when visible & auto-sync enabled
    periodicTimer = setInterval(() => {
        if (document.visibilityState === 'visible' && isSyncConfigured()) {
            const cfg = getSyncConfig();
            if (cfg.autoSync) {
                syncNow();
            }
        }
    }, 60000);

    // Initial startup sync
    const cfg = getSyncConfig();
    if (cfg.token && cfg.gistId && cfg.autoSync) {
        setTimeout(() => {
            syncNow();
        }, 600);
    } else if (cfg.token && cfg.gistId) {
        setRuntimeStatus(navigator.onLine ? 'idle' : 'offline', null);
    }
}
