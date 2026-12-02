/**
 * MmDirectoryCache.js
 * Lokaler Cache der Mängelmeldungs-Stammdaten: Wohneinheiten je Objekt und Mieterdaten je Wohneinheit.
 *
 * - Wird beim Offline-Vorladen ("Gebäude-Daten laden") mitgeladen.
 * - Wird periodisch per Polling aktualisiert (MM_DIRECTORY_POLL_MS), zusätzlich beim Login,
 *   beim Wiederherstellen der Verbindung und wenn die App wieder sichtbar wird.
 * - Der Abruf nutzt eine Version (Hash): Ist der Bestand unverändert, überträgt der Server nur `unchanged`.
 * - Die Mängelmeldung liest zuerst aus diesem Cache; nur ohne Treffer wird live nachgeladen.
 * - Der Cache enthält personenbezogene Daten (Namen, E-Mail, Telefon) und wird beim Abmelden gelöscht.
 */

import { ref } from 'vue'
import { apiMm } from '@/api/ApiMm.js'
import { getToken } from '@/stores/GlobalToken.js'
import indexedDBHelper, { STORES } from '@/utils/IndexedDBHelper.js'

const CACHE_KEY = 'mm_directory'

/** Intervall des Hintergrund-Pollings (15 Minuten) */
export const MM_DIRECTORY_POLL_MS = 15 * 60 * 1000

/** Mindestabstand zwischen zwei Abrufen durch Sichtbarkeits-/Online-Ereignisse */
const EVENT_SYNC_MIN_GAP_MS = 60 * 1000

const state = {
  data: null,          // { version, streets, tenants, syncedAt }
  timer: null,
  inFlight: null,
  lastSyncAt: 0,
  listenersAttached: false,
}

/** Zeitpunkt der letzten erfolgreichen Synchronisation (ISO), für die UI */
export const mmDirectorySyncedAt = ref(null)

function setData(data) {
  state.data = data
  mmDirectorySyncedAt.value = data?.syncedAt ?? null
}

/**
 * Liest den gespeicherten Stand aus IndexedDB (einmalig, danach aus dem Speicher).
 * @returns {Promise<Object|null>}
 */
export async function loadMmDirectory() {
  if (state.data) return state.data
  try {
    const record = await indexedDBHelper.get(STORES.METADATA, CACHE_KEY)
    if (record?.value?.streets) setData(record.value)
  } catch (error) {
    console.warn('MM-Stammdaten konnten nicht aus dem Cache gelesen werden:', error)
  }
  return state.data
}

/**
 * Wohneinheiten eines Objekts aus dem Cache.
 * @param {string|number} street  Objekt-ID (wie mm_whg.haus)
 * @returns {Array|null} null, wenn für dieses Objekt nichts im Cache ist
 */
export function getCachedUnits(street) {
  const units = state.data?.streets?.[String(street)]
  return Array.isArray(units) ? units : null
}

/**
 * Mieterdaten einer Wohneinheit aus dem Cache.
 * @param {string} whg  Wohnungs-Kennung (mm_whg.value)
 * @returns {{name: string, email: string, tel: string[], trade: number}|null}
 */
export function getCachedTenant(whg) {
  const tenant = state.data?.tenants?.[String(whg)]
  return tenant ?? null
}

/**
 * Holt den Stammdaten-Bestand vom Server und speichert ihn lokal.
 * Parallele Aufrufe teilen sich einen Abruf.
 *
 * @param {{force?: boolean}} options  force: ohne Version abrufen (vollständiger Stand)
 * @returns {Promise<{success: boolean, unchanged?: boolean, skipped?: string, error?: string}>}
 */
export function syncMmDirectory({ force = false } = {}) {
  if (state.inFlight) return state.inFlight

  if (!getToken()) return Promise.resolve({ success: false, skipped: 'no-token' })
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return Promise.resolve({ success: false, skipped: 'offline' })
  }

  state.inFlight = (async () => {
    try {
      await loadMmDirectory()
      const knownVersion = force ? '' : (state.data?.version ?? '')
      const res = await apiMm.getDirectory(knownVersion)
      state.lastSyncAt = Date.now()

      if (!res.success) {
        return { success: false, error: res.error || 'Stammdaten konnten nicht geladen werden' }
      }

      if (res.unchanged && state.data) {
        // Inhalt unverändert: nur den Abrufzeitpunkt auffrischen
        const next = { ...state.data, syncedAt: new Date().toISOString() }
        await indexedDBHelper.set(STORES.METADATA, { key: CACHE_KEY, value: next })
        setData(next)
        return { success: true, unchanged: true }
      }

      const next = {
        version: res.version,
        streets: res.streets,
        tenants: res.tenants,
        syncedAt: new Date().toISOString(),
      }
      await indexedDBHelper.set(STORES.METADATA, { key: CACHE_KEY, value: next })
      setData(next)
      return { success: true, unchanged: false }
    } catch (error) {
      console.warn('MM-Stammdaten-Sync fehlgeschlagen:', error)
      return { success: false, error: error?.message || String(error) }
    } finally {
      state.inFlight = null
    }
  })()

  return state.inFlight
}

function onSyncTrigger() {
  if (Date.now() - state.lastSyncAt < EVENT_SYNC_MIN_GAP_MS) return
  syncMmDirectory()
}

function onVisibilityChange() {
  if (document.visibilityState === 'visible') onSyncTrigger()
}

/**
 * Startet das Polling. Idempotent: ein zweiter Aufruf tut nichts.
 * Sofort ein erster Abgleich (prüft Version, überträgt bei Gleichstand fast nichts).
 */
export function startMmDirectoryPolling() {
  if (state.timer) return
  state.timer = setInterval(() => { syncMmDirectory() }, MM_DIRECTORY_POLL_MS)

  if (typeof window !== 'undefined' && !state.listenersAttached) {
    window.addEventListener('online', onSyncTrigger)
    document.addEventListener('visibilitychange', onVisibilityChange)
    state.listenersAttached = true
  }

  syncMmDirectory()
}

/** Stoppt das Polling und die Ereignis-Listener. */
export function stopMmDirectoryPolling() {
  if (state.timer) {
    clearInterval(state.timer)
    state.timer = null
  }
  if (typeof window !== 'undefined' && state.listenersAttached) {
    window.removeEventListener('online', onSyncTrigger)
    document.removeEventListener('visibilitychange', onVisibilityChange)
    state.listenersAttached = false
  }
}

/**
 * Löscht den lokalen Stammdaten-Cache (beim Abmelden, da personenbezogen).
 */
export async function clearMmDirectory() {
  stopMmDirectoryPolling()
  state.data = null
  state.lastSyncAt = 0
  mmDirectorySyncedAt.value = null
  try {
    await indexedDBHelper.delete(STORES.METADATA, CACHE_KEY)
  } catch (error) {
    console.warn('MM-Stammdaten-Cache konnte nicht gelöscht werden:', error)
  }
}
