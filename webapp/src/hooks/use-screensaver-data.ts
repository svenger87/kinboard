"use client";

import { useState, useEffect, useMemo, useRef, useCallback } from "react";
import { useClock } from "@/hooks/use-clock";
import { useBirthdays, useEvents, useHolidayEntries, usePeople, usePhotoSource, useNews, useEnergyConfig, useTeslaConfig, useHomeAssistantEntityStates, useToday, useWeather } from "@/hooks";
import { useScreensaverSettings } from "@/hooks/use-screensaver-settings";
import { screensaverListCount } from "@/types/screensaver";
import { nextEventLine } from "@/lib/next-event-line";
import { isScreensaverNight } from "@/lib/screensaver-night";
import { useCreatureBedtime, useFamilyTimeZone } from "@/hooks/use-creature-mood";
import { useFamilyStore } from "@/stores/family-store";
import { format, differenceInDays, setYear, addYears, isSameDay, addDays, startOfDay, endOfDay, parseISO } from "date-fns";
import { type Locale } from "date-fns/locale";
import { entryListDay, HOLIDAY_COLOR, keyToDate } from "@/lib/holiday-entries";
import { toLocalDateKey } from "@/lib/local-date";
import { useTimeFormat } from "@/hooks/use-time-format";
import { aspectOf } from "@/lib/photo-fit";
import { useIntlLocale } from "@/hooks/use-intl-locale";
import { formatDay } from "@/lib/format-day";
import { photoTakenDateLabel } from "@/lib/photo-info";
import { PhotoBlobCache, PhotoRotation, type LoadedPhoto, type PhotoLoader } from "@/lib/screensaver-photo-cache";
import type { ScreensaverPhoto } from "@/hooks/use-photo-source";
import { eventLocalRange } from "@/lib/all-day";
import { useFamilyDisplayZone } from "@/hooks/use-family-time";
import { fromFamilyWall } from "@/lib/family-wall-time";

/** Delay before cleaning up old blob URLs, allowing animations to finish (ms) */
const BLOB_CLEANUP_DELAY = 2500;

// No default photos — screensaver shows clock-only mode when Immich is not connected
const DEFAULT_PHOTOS: string[] = [];

// Parse date string safely without timezone shift
// "1990-01-28" should be January 28th local, not UTC midnight
export function parseBirthdayDate(dateStr: string): Date {
  return parseISO(dateStr + "T12:00:00");
}

// `now` defaults to the current date; pass a tick value (see `useToday`) so
// callers recompute when the calendar day rolls over.
export function getNextBirthday(date: Date, now: Date = new Date()): Date {
  const today = startOfDay(now);
  const thisYearBirthday = startOfDay(setYear(date, today.getFullYear()));

  if (differenceInDays(today, thisYearBirthday) > 0) {
    return addYears(thisYearBirthday, 1);
  }
  return thisYearBirthday;
}

export function getDaysUntilBirthday(date: Date, now: Date = new Date()): number {
  const nextBirthday = getNextBirthday(date, now);
  return differenceInDays(startOfDay(nextBirthday), startOfDay(now));
}

export function calculateUpcomingAge(birthDate: Date, now: Date = new Date()): number {
  const nextBirthday = getNextBirthday(birthDate, now);
  return nextBirthday.getFullYear() - birthDate.getFullYear();
}

export function formatEventTime(
  start: Date,
  allDay: boolean | undefined,
  labels: { today: string; tomorrow: string },
  dateLocale: Locale,
  // Passed in rather than read here: this is a module-level helper, so it
  // can't call the hook that knows the household's 24-hour setting.
  formatTime: (value: Date | string | number) => string,
  // The family's today (#700): `start` is the family's wall time, and so is this.
  today: Date,
): string {
  const onToday = (d: Date) => isSameDay(d, today);
  const onTomorrow = (d: Date) => isSameDay(d, addDays(today, 1));
  if (allDay) {
    if (onToday(start)) return labels.today;
    if (onTomorrow(start)) return labels.tomorrow;
    return format(start, "EEE", { locale: dateLocale });
  }
  const timeStr = formatTime(start);
  if (onToday(start)) return `${labels.today}, ${timeStr}`;
  if (onTomorrow(start)) return `${labels.tomorrow}, ${timeStr}`;
  return `${format(start, "EEE", { locale: dateLocale })}, ${formatTime(start)}`;
}


/**
 * Decode the image behind a blob URL before it is shown, and report its shape.
 *
 * Having the bytes is not the same as being able to paint them. A photo layer
 * whose <img> mounts over an undecoded source paints nothing until the decoder
 * catches up, and on an ARM panel decoding a wall-sized JPEG takes long enough
 * for the crossfade to run ahead of the picture — the outgoing photo fades
 * over a blank — and for the layer to measure the photo late and change its
 * fit mid-fade. Decoding here, at load time, means the layer that later mounts
 * with this URL paints the finished picture from its first frame, and the
 * shape is already known when it does. Null when the image cannot be decoded
 * at all, which the callers treat like a failed fetch.
 */
async function decodeBlobImage(
  blobUrl: string,
): Promise<{ width: number; height: number } | null> {
  const img = new Image();
  img.src = blobUrl;
  const waitForLoad = () =>
    new Promise<void>((resolve, reject) => {
      if (img.complete && img.naturalWidth > 0) {
        resolve();
        return;
      }
      img.onload = () => resolve();
      img.onerror = () => reject(new Error("image failed to load"));
    });
  try {
    if (typeof img.decode === "function") {
      await img.decode();
    } else {
      await waitForLoad();
    }
  } catch {
    // decode() can refuse an image the loader still accepts; only a failure
    // of both means the picture is unusable.
    try {
      await waitForLoad();
    } catch {
      return null;
    }
  }
  if (img.naturalWidth <= 0 || img.naturalHeight <= 0) return null;
  return { width: img.naturalWidth, height: img.naturalHeight };
}

/**
 * Load a photo as a blob, decode it, and hand out the object URL to show.
 *
 * The decode is part of loading, not an extra step: the URL is only handed
 * out once the picture behind it can be painted whole, and its shape is
 * measured so the layer that shows it starts with the right fit. A photo
 * that cannot be decoded is a failed load, and its object URL is revoked
 * rather than leaked. The signal aborts the download when the screensaver
 * goes away.
 */
const loadPhotoBlob: PhotoLoader = async (url, signal) => {
  const response = await fetch(url, { signal });
  if (!response.ok) return null;
  const blob = await response.blob();
  const blobUrl = URL.createObjectURL(blob);
  const decoded = await decodeBlobImage(blobUrl);
  if (!decoded || signal.aborted) {
    URL.revokeObjectURL(blobUrl);
    return null;
  }
  return { blobUrl, aspect: aspectOf(decoded.width, decoded.height) };
};

/** The shape to fit a photo by: the source's own dimensions, else measured. */
function loadedAspect(loaded: LoadedPhoto<ScreensaverPhoto> | null): number | null {
  if (!loaded) return null;
  return aspectOf(loaded.photo.width, loaded.photo.height) ?? loaded.measuredAspect;
}

/**
 * Everything the screensaver shows that is data rather than presentation: the
 * clock and date, the line before the next event, the weather, the upcoming
 * events (holidays among them), birthdays, news, the energy and Tesla values,
 * and which photo is on screen. The built-in screensaver and the widgets that
 * show the same content read it from here, so they cannot disagree.
 *
 * Every derived array and object is memoised: the result is passed on to
 * components whose effects depend on its identity.
 */
export function useScreensaverData({ photos }: { photos?: string[] } = {}) {
  const { use24Hour } = useTimeFormat();
  const intlLocale = useIntlLocale();

  // Configurable photo rotation interval from settings
  const { photoRotationInterval, settings: screensaverSettings } = useScreensaverSettings();
  const eventCount = screensaverListCount(screensaverSettings.eventCount, 4);
  const birthdayCount = screensaverListCount(screensaverSettings.birthdayCount, 3);
  const showBirthdays = screensaverSettings.showBirthdays ?? true;
  const showNextEvent = screensaverSettings.showNextEvent ?? true;
  const photoRotationMs = photoRotationInterval * 1000;

  // Update clock every 60 seconds - screensaver only shows hours:minutes, not seconds
  // Without the second argument this defaulted to 24-hour, so the screensaver
  // ignored the household's setting entirely (issue #198).
  // `date` is the family's wall time (shown), `instant` the moment (compared).
  const { hours, minutes, date, instant } = useClock(60000, use24Hour);
  // Night (RFC-021 §3.4): during the family's bedtime, a dim clock alone.
  const familyTimeZone = useFamilyTimeZone();
  const bedtime = useCreatureBedtime();
  const nightNow = isScreensaverNight(screensaverSettings.night, instant, familyTimeZone, bedtime);
  // The photo on screen and the one fading out, each with the picture and
  // the photo it was loaded for (lib/screensaver-photo-cache.ts), so what
  // the information line says always belongs to what is shown — however
  // the list has been refetched since.
  const [current, setCurrent] = useState<LoadedPhoto<ScreensaverPhoto> | null>(null);
  const [previous, setPrevious] = useState<LoadedPhoto<ScreensaverPhoto> | null>(null);
  // The shuffled running order, by photo id. Not state: advancing the bag
  // must not re-render — the rotation effect already re-runs on every
  // photo change.
  const [rotation] = useState(() => new PhotoRotation());

  // Fetch birthdays and events
  const { data: birthdays } = useBirthdays();
  const { data: people } = usePeople();

  // Fetch news
  const { data: news } = useNews();

  // Re-render at midnight so the query window and the birthday countdowns
  // follow the day. Nothing unmounts a screensaver, so without this it would
  // still be asking for the week it started in a week later.
  const today = useToday();
  const displayZone = useFamilyDisplayZone();

  // Get events for the next 7 days of the family's (#700): the window's
  // ends are its wall times, asked for as the instants they name.
  const { startDate, endDate } = useMemo(() => {
    const start = new Date(today); // useToday() is already start-of-day
    return {
      startDate: fromFamilyWall(start, displayZone).toISOString(),
      endDate: fromFamilyWall(endOfDay(addDays(start, 7)), displayZone).toISOString(),
    };
  }, [today, displayZone]);
  const { data: events } = useEvents(startDate, endDate);
  // Public and school holidays in the same window, behind the calendar's
  // holiday switch; one a holiday calendar already lists is not listed twice.
  const todayKey = toLocalDateKey(new Date(today));
  const { entries: holidays } = useHolidayEntries(todayKey, toLocalDateKey(endOfDay(addDays(new Date(today), 7))), events, { eventList: true });

  // Fetch photos from configured source (Immich or Unsplash)
  const { photos: sourcePhotos, isLoading: photosLoading } = usePhotoSource();
  const family = useFamilyStore((s) => s.family);

  // Weather chip (renders nothing when unconfigured)
  // `weather` is null when the server has no weather service (no API key);
  // a location it cannot resolve is an error, with no data.
  const { data: weather, isError: weatherFailed } = useWeather();

  // Fetch energy config and entity states for screensaver solar widget
  const energyConfig = useEnergyConfig();
  const energyEntityIds = useMemo(() => {
    if (!energyConfig?.show_on_screensaver) return [];
    return [
      energyConfig.solar_power,
      energyConfig.battery_soc,
      energyConfig.grid_power,
    ].filter((id): id is string => !!id);
  }, [energyConfig]);
  const { data: energyEntities } = useHomeAssistantEntityStates(
    energyEntityIds,
    !!energyConfig?.show_on_screensaver
  );

  // Parse energy values
  const solarPower = useMemo(() => {
    if (!energyConfig?.solar_power || !energyEntities) return null;
    const entity = energyEntities.find(e => e.entity_id === energyConfig.solar_power);
    return entity ? parseFloat(entity.state) : null;
  }, [energyConfig, energyEntities]);

  const batterySoc = useMemo(() => {
    if (!energyConfig?.battery_soc || !energyEntities) return null;
    const entity = energyEntities.find(e => e.entity_id === energyConfig.battery_soc);
    return entity ? parseFloat(entity.state) : null;
  }, [energyConfig, energyEntities]);

  const gridPower = useMemo(() => {
    if (!energyConfig?.grid_power || !energyEntities) return null;
    const entity = energyEntities.find(e => e.entity_id === energyConfig.grid_power);
    return entity ? parseFloat(entity.state) : null;
  }, [energyConfig, energyEntities]);

  // Fetch Tesla config and entity states for screensaver Tesla widget
  const teslaConfig = useTeslaConfig();
  const teslaEntityIds = useMemo(() => {
    if (!teslaConfig?.show_on_screensaver) return [];
    return [
      teslaConfig.battery_level,
      teslaConfig.battery_range,
      teslaConfig.charging_rate || teslaConfig.charger_power,
    ].filter((id): id is string => !!id);
  }, [teslaConfig]);
  const { data: teslaEntities } = useHomeAssistantEntityStates(
    teslaEntityIds,
    !!teslaConfig?.show_on_screensaver
  );

  // Parse Tesla values
  const teslaBattery = useMemo(() => {
    if (!teslaConfig?.battery_level || !teslaEntities) return null;
    const entity = teslaEntities.find(e => e.entity_id === teslaConfig.battery_level);
    return entity ? parseFloat(entity.state) : null;
  }, [teslaConfig, teslaEntities]);

  const teslaRange = useMemo(() => {
    if (!teslaConfig?.battery_range || !teslaEntities) return null;
    const entity = teslaEntities.find(e => e.entity_id === teslaConfig.battery_range);
    return entity ? parseFloat(entity.state) : null;
  }, [teslaConfig, teslaEntities]);

  const teslaChargingRate = useMemo(() => {
    const sensorId = teslaConfig?.charging_rate || teslaConfig?.charger_power;
    if (!sensorId || !teslaEntities) return null;
    const entity = teslaEntities.find(e => e.entity_id === sensorId);
    return entity ? parseFloat(entity.state) : null;
  }, [teslaConfig, teslaEntities]);

  const showEnergyWidget = energyConfig?.show_on_screensaver && solarPower !== null;
  const showTeslaWidget = teslaConfig?.show_on_screensaver && teslaBattery !== null;

  // Use source photos if available, otherwise use props or default. Plain
  // URLs passed in are their own ids.
  const photoList = useMemo<ScreensaverPhoto[]>(() => {
    if (sourcePhotos && sourcePhotos.length > 0) return sourcePhotos;
    return (photos || DEFAULT_PHOTOS).map((url) => ({ id: url, url }));
  }, [sourcePhotos, photos]);
  const photoUrls = useMemo(() => photoList.map((p) => p.url), [photoList]);
  const photoIds = useMemo(() => photoList.map((p) => p.id), [photoList]);

  // Photos already reported to Unsplash this session. Their guidelines want
  // one request per display event, not one per render.
  const reportedDownloads = useRef<Set<string>>(new Set());

  // Metadata of the photo on screen (for Unsplash attribution and the
  // photo-information line) — read off the loaded photo itself, never off
  // the list by position.
  const currentPhotoMetadata = current?.photo.metadata ?? null;

  // The current photo's taken-at day, for the photo-information line:
  // the day it was where it was taken, written as a number
  // ("2025/03/14"). Null for a source that cannot date its photos.
  const currentPhotoDateLabel = useMemo(() => {
    if (!current) return null;
    return photoTakenDateLabel(current.photo.takenAt, current.photo.takenAtUtcOffsetSec);
  }, [current]);

  // Dimensions where the source reports them (the uploaded library does; the
  // other four do not). A silent source gets its answer from the loader
  // instead: every photo is decoded before it is shown, and its measured
  // shape travels with it, so a photo layer knows its fit from its first
  // frame — including when it is remounted as the outgoing layer of the next
  // crossfade — rather than measuring on load and changing its mind
  // mid-fade. null means "nobody knows yet; measure on load".
  const currentAspect = loadedAspect(current);
  const previousAspect = loadedAspect(previous);

  // Tell Unsplash the photo was displayed.
  //
  // Their guidelines: "When your application performs something similar to a
  // download (like when a user chooses the image to include in a blog post,
  // set as a header, etc.), you must send a request to the download endpoint."
  // Showing one as wallpaper is that event, and Tiedenwerk has never sent it —
  // which is how a photographer's download count reflects the use.
  //
  // Fire and forget, once per photo per session: it reports something that
  // already happened, so a failure must not affect what happens next.
  useEffect(() => {
    const downloadLocation = currentPhotoMetadata?.downloadLocation;
    const familyId = family?.id;
    if (!downloadLocation || !familyId) return;
    if (reportedDownloads.current.has(downloadLocation)) return;
    reportedDownloads.current.add(downloadLocation);

    void fetch("/api/unsplash/track-download", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ family_id: familyId, download_location: downloadLocation }),
      keepalive: true,
    }).catch(() => {
      // Reporting is best-effort; the screensaver carries on regardless.
    });
  }, [currentPhotoMetadata, family?.id]);

  // Decoded photos by id. Made in an effect rather than during render so
  // that its dispose (abort what is loading, revoke every object URL) runs
  // exactly when the screensaver goes away — and a load that finishes after
  // that revokes itself instead of leaking a full-size picture.
  const [cache, setCache] = useState<PhotoBlobCache<ScreensaverPhoto> | null>(null);
  useEffect(() => {
    const created = new PhotoBlobCache<ScreensaverPhoto>(loadPhotoBlob, (url) => URL.revokeObjectURL(url));
    setCache(created);
    return () => created.dispose();
  }, []);

  const photoById = useCallback(
    (id: string | null) => (id === null ? undefined : photoList.find((p) => p.id === id)),
    [photoList],
  );

  // Initialize: load the first photo of a freshly dealt bag
  useEffect(() => {
    if (!cache || photoList.length === 0 || current) return;
    let alive = true;
    const photo = photoById(rotation.next(photoIds, null));
    if (photo) {
      void cache.ensure(photo).then((loaded) => {
        if (alive && loaded) setCurrent(loaded);
      });
    }
    return () => {
      alive = false;
    };
  }, [cache, photoList, photoIds, current, rotation, photoById]);

  // Rotate photos at configured interval — preload fully before switching
  useEffect(() => {
    // No photos at night: nothing to show them, nothing to download.
    if (!cache || nightNow || photoList.length <= 1 || !current) return;
    let alive = true;

    const timer = setInterval(async () => {
      // A new set of photos arrived (a refetch), or the bag ran out — the
      // rotation deals a fresh one rather than indexing into a stale order.
      const photo = photoById(rotation.next(photoIds, current.photo.id));
      if (!photo) return;

      // Ensure the next image is ready before switching — fetched and
      // decoded, so the incoming layer paints the finished picture from the
      // crossfade's first frame. Shares the preload's fetch if it is still
      // running.
      const next = await cache.ensure(photo);
      if (!alive || !next) return; // skip transition if load failed

      // Set all state atomically — React batches these, so only one render
      setPrevious(current);
      setCurrent(next);

      // Cleanup old blobs after crossfade animation completes. Not cleared
      // with the effect: it frees the photo that just faded out, and on a
      // disposed cache it does nothing.
      setTimeout(() => {
        cache.retain([next.photo.id, current.photo.id]);
      }, BLOB_CLEANUP_DELAY);
    }, photoRotationMs);

    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [cache, photoList, photoIds, current, photoRotationMs, nightNow, rotation, photoById]);

  // Proactively preload the next image mid-interval so it's ready when the timer fires
  useEffect(() => {
    if (!cache || nightNow || photoList.length <= 1 || !current) return;

    const preloadTimer = setTimeout(() => {
      // Preload the photo that is genuinely next — the running order knows.
      const photo = photoById(rotation.peek(photoIds, current.photo.id));
      if (photo) void cache.ensure(photo);
    }, photoRotationMs / 2);

    return () => clearTimeout(preloadTimer);
  }, [cache, photoList, photoIds, current, photoRotationMs, nightNow, rotation, photoById]);

  const currentPhotoIndex = current ? photoIds.indexOf(current.photo.id) : -1;
  const previousPhotoIndex = previous ? photoIds.indexOf(previous.photo.id) : -1;

  const formattedDate = date.toLocaleDateString(intlLocale, {
    weekday: "long",
    day: "numeric",
    month: "long",
  });

  // Birthdays in the next 30 days, all of them: a layout's birthday list
  // shows as many as fit its box. The built-in shows the first few, below.
  const birthdaysAhead = useMemo(() => {
    if (!birthdays) return [];
    return birthdays
      .map((birthday) => {
        const person = people?.find((p) => p.id === birthday.person_id);
        return {
          id: birthday.id,
          name: birthday.name,
          date: parseBirthdayDate(birthday.date),
          daysUntil: getDaysUntilBirthday(parseBirthdayDate(birthday.date), new Date(today)),
          personColor: person?.color,
        };
      })
      .filter((b) => b.daysUntil <= 30)
      .sort((a, b) => a.daysUntil - b.daysUntil);
  }, [birthdays, people, today]);

  // Process upcoming birthdays (next 30 days)
  const upcomingBirthdays = useMemo(
    () => (showBirthdays ? birthdaysAhead.slice(0, birthdayCount) : []),
    [birthdaysAhead, showBirthdays, birthdayCount],
  );

  // Process upcoming events. Holidays are all-day items among them, counted
  // against the same rows (four unless the family chose 1 to 5); a break already under way is filed under
  // today, with the day it ends.
  const eventsAhead = useMemo(() => {
    const holidayItems = holidays.map((h) => ({
      id: h.id,
      title: h.emoji ? `${h.emoji} ${h.title}` : h.title,
      start: entryListDay(h, todayKey),
      allDay: true,
      location: null as string | null,
      color: HOLIDAY_COLOR,
      personName: null as string | null,
      personColor: null as string | null,
      personAvatar: null as string | null,
      holiday: h.kind,
      until: h.endKey > h.startKey ? formatDay(keyToDate(h.endKey), intlLocale, "weekdayDayMonthCompact") : null,
    }));
    const eventItems = (events ?? [])
      .map((event) => {
        const personId = event.person_id || event.calendar?.person_id;
        const person = personId ? people?.find((p) => p.id === personId) : undefined;
        return {
          id: event.id,
          title: event.title,
          // An all-day event on its own date (#733).
          start: eventLocalRange(event, displayZone).start,
          allDay: event.all_day ?? false,
          location: event.location,
          color: person?.color || event.calendar?.color || "#3b82f6",
          personName: person?.name ?? null,
          personColor: person?.color ?? null,
          personAvatar: person?.avatar_url ?? null,
          holiday: null,
          until: null,
        };
      });
    // Holidays first, so on a tie the sort (stable) keeps them ahead.
    return [...holidayItems, ...eventItems]
      .sort((a, b) => a.start.getTime() - b.start.getTime());
  }, [events, people, holidays, todayKey, intlLocale, displayZone]);
  // The built-in lists the first few; a layout's list as many as fit its box.
  const upcomingEvents = useMemo(() => eventsAhead.slice(0, eventCount), [eventsAhead, eventCount]);

  // In the hour before an event that starts at a time, one line under the
  // date (RFC-021 §3.2). `instant` is the clock's, so it moves on the
  // minute; minutes until a start are the same in every zone.
  const soon = useMemo(() => {
    if (!showNextEvent) return null;
    return nextEventLine(
      (events ?? []).map((e) => ({
        title: e.title,
        start: new Date(e.start_at),
        allDay: e.all_day ?? false,
        personId: e.person_id || e.calendar?.person_id || null,
      })),
      instant,
      people ?? [],
    );
  }, [showNextEvent, events, instant, people]);

  return {
    hours,
    minutes,
    date,
    nightNow,
    formattedDate,
    soon,
    weather,
    weatherFailed,
    upcomingEvents,
    upcomingBirthdays,
    eventsAhead,
    birthdaysAhead,
    news,
    showEnergyWidget,
    showTeslaWidget,
    solarPower,
    batterySoc,
    gridPower,
    teslaBattery,
    teslaRange,
    teslaChargingRate,
    photoUrls,
    photoCount: photoUrls.length,
    photosLoading,
    photoIndex: currentPhotoIndex,
    previousPhotoIndex,
    currentPhotoKey: current?.photo.id ?? null,
    previousPhotoKey: previous?.photo.id ?? null,
    currentBlobUrl: current?.blobUrl ?? null,
    previousBlobUrl: previous?.blobUrl ?? null,
    currentAspect,
    previousAspect,
    currentPhotoMetadata,
    currentPhotoDateLabel,
  };
}
