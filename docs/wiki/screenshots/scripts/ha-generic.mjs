// ha-generic.mjs — the generic Home Assistant household the screenshots show.
//
// The prod database names its Home Assistant devices after the house: room
// names, furniture the lamps stand on, the vacuum's and the battery's model,
// the car's model. 4-anonymize.mjs maps every one of those onto the fixed set
// below (consistently, so every reference still resolves), and
// generate-mock-entities.mjs serves the same set from mock HA, with
// believable states.
//
// Nothing in this file may come from the real house. The real names are read
// from the database at run time and held in memory only.

/** HA domains whose `<domain>.<object_id>` strings are entity ids. */
export const HA_DOMAINS = [
  "alarm_control_panel", "automation", "binary_sensor", "button", "camera", "climate", "cover",
  "device_tracker", "event", "fan", "humidifier", "input_boolean", "input_number", "input_select",
  "light", "lock", "media_player", "number", "person", "scene", "script", "select", "sensor",
  "switch", "update", "vacuum", "water_heater", "weather", "zone",
];
export const ENTITY_RE = new RegExp(`^(${HA_DOMAINS.join("|")})\\.[a-z0-9_]+$`);

/** Rooms, in the order they are handed out, with a fitting icon. */
export const ROOMS = [
  ["Küche", "utensils"], ["Kinderzimmer", "baby"], ["Keller", "warehouse"], ["Arbeitszimmer", "briefcase"],
  ["Bad", "bath"], ["Schlafzimmer", "bed-double"], ["Esszimmer", "coffee"], ["Garten", "tree"],
];
/** Camera names (settings.cameras), by position. */
export const CAMERAS = ["Eingang", "Hof", "Garage", "Keller"];
/** The car's nickname (vehicles.nickname). */
export const VEHICLE_NAME = "E-Auto";

const W = (unit, dc, sc = "measurement") => ({ unit_of_measurement: unit, device_class: dc, state_class: sc });

/** Lamps, handed out in order to the real lights (room by room, rooms in order). */
const LIGHTS = [
  ["light.ceiling_lamp", "Deckenlampe"], ["light.pendant_lamp", "Hängelampe"], ["light.reading_lamp", "Leselampe"],
  ["light.string_lights", "Lichterkette"], ["light.desk_lamp", "Schreibtischlampe"], ["light.night_light", "Nachtlicht"],
  ["light.floor_lamp", "Stehlampe"], ["light.wall_lamp", "Wandlampe"],
].map(([id, name]) => ({ id, name, state: "on", attrs: { supported_color_modes: ["onoff"], brightness: 200 } }));

/** Media players, handed out in order to the media_players rows. */
const MEDIA = [
  { id: "media_player.kitchen_radio", name: "Küchenradio", state: "playing", attrs: { media_title: "Morning Coffee", media_artist: "The Bright Sides", media_album_name: "Weekday", volume_level: 0.34, is_volume_muted: false, shuffle: false, supported_features: 53309 } },
  { id: "media_player.living_room_tv", name: "Fernseher", state: "off", attrs: { source: "HDMI 1", source_list: ["HDMI 1", "HDMI 2", "Streaming", "Live TV"], volume_level: 0.2, is_volume_muted: false, supported_features: 22925 } },
  { id: "media_player.speaker", name: "Lautsprecher", state: "idle", attrs: { volume_level: 0.3, is_volume_muted: false, supported_features: 53309 } },
  { id: "media_player.music_box", name: "Musikbox", state: "off", attrs: { volume_level: 0.25, is_volume_muted: false, supported_features: 22925 } },
];

/** The vacuum: the real vacuum entity and the sensors named after it. */
const VACUUM = { id: "vacuum.saugroboter", name: "Saugroboter", state: "docked", attrs: { battery_level: 100 } };
const VACUUM_SENSORS = [
  [/batter|akku/, { id: "sensor.saugroboter_akku", name: "Saugroboter Akku", state: "100", attrs: W("%", "battery") }],
  [/fortschritt|progress/, { id: "sensor.saugroboter_fortschritt", name: "Saugroboter Fortschritt", state: "100", attrs: { unit_of_measurement: "%" } }],
  [/status|state/, { id: "sensor.saugroboter_status", name: "Saugroboter Status", state: "Angedockt", attrs: {} }],
];

/**
 * The car, by vehicle config field. The prefix has two segments on purpose:
 * the Tesla driver infers "this car's entities" from the first two segments
 * of a configured id.
 */
const VEHICLE = {
  doors: ["binary_sensor.e_auto_tueren", "Türen", "off", { device_class: "door" }],
  frunk: ["cover.e_auto_frunk", "Frunk", "closed", { current_position: 0 }],
  state: ["binary_sensor.e_auto_status", "Status", "off", { device_class: "opening" }],
  trunk: ["cover.e_auto_kofferraum", "Kofferraum", "closed", { current_position: 0 }],
  locked: ["lock.e_auto_schloss", "Schloss", "locked", {}],
  windows: ["cover.e_auto_fenster", "Fenster", "closed", { current_position: 0 }],
  location: ["device_tracker.e_auto_standort", "Standort", "home", { latitude: 52.52, longitude: 13.405 }],
  odometer: ["sensor.e_auto_kilometerstand", "Kilometerstand", "12847.3", W("km", "distance", "total_increasing")],
  charge_limit: ["number.e_auto_ladelimit", "Ladelimit", "80", { unit_of_measurement: "%", min: 50, max: 100, step: 1, mode: "slider" }],
  battery_level: ["sensor.e_auto_akkustand", "Akkustand", "67", W("%", "battery")],
  battery_range: ["sensor.e_auto_reichweite", "Reichweite", "245.4", { unit_of_measurement: "km", device_class: "distance" }],
  charger_power: ["sensor.e_auto_ladeleistung", "Ladeleistung", "0", W("kW", "power")],
  charging_rate: ["sensor.e_auto_laderate", "Laderate", "0", { unit_of_measurement: "km/h" }],
  climate_state: ["climate.e_auto_klima", "Klima", "heat", { current_temperature: 21.5, temperature: 22, hvac_modes: ["off", "heat", "auto"], min_temp: 7, max_temp: 30 }],
  charging_state: ["sensor.e_auto_ladestatus", "Ladestatus", "Disconnected", {}],
  tire_pressure_fl: ["sensor.e_auto_reifendruck_vorne_links", "Reifendruck vorne links", "2.8", W("bar", "pressure")],
  tire_pressure_fr: ["sensor.e_auto_reifendruck_vorne_rechts", "Reifendruck vorne rechts", "2.8", W("bar", "pressure")],
  tire_pressure_rl: ["sensor.e_auto_reifendruck_hinten_links", "Reifendruck hinten links", "2.7", W("bar", "pressure")],
  tire_pressure_rr: ["sensor.e_auto_reifendruck_hinten_rechts", "Reifendruck hinten rechts", "2.8", W("bar", "pressure")],
  inside_temperature: ["sensor.e_auto_innentemperatur", "Innentemperatur", "21.5", { unit_of_measurement: "°C", device_class: "temperature" }],
  outside_temperature: ["sensor.e_auto_aussentemperatur", "Außentemperatur", "21.5", { unit_of_measurement: "°C", device_class: "temperature" }],
  charge_energy_added: ["sensor.e_auto_ladeenergie", "Geladene Energie", "12.4", W("kWh", "energy", "total_increasing")],
  time_to_full_charge: ["sensor.e_auto_restladezeit", "Restladezeit", "0", { unit_of_measurement: "min", device_class: "duration" }],
};

/** The energy setup (battery storage with solar input, and the meter), by energy_config field. */
const ENERGY = {
  battery_soc: ["sensor.batteriespeicher_ladezustand", "Batteriespeicher Ladezustand", "78", W("%", "battery")],
  solar_power: ["sensor.batteriespeicher_solarleistung", "Batteriespeicher Solarleistung", "2418", W("W", "power")],
  battery_power: ["sensor.batteriespeicher_leistung", "Batteriespeicher Leistung", "820", W("W", "power")],
  battery_charge_power: ["sensor.batteriespeicher_ladeleistung", "Batteriespeicher Ladeleistung", "0", W("W", "power")],
  battery_discharge_power: ["sensor.batteriespeicher_entladeleistung", "Batteriespeicher Entladeleistung", "820", W("W", "power")],
  grid_to_battery_power: ["sensor.batteriespeicher_netzladeleistung", "Batteriespeicher Netzladeleistung", "0", W("W", "power")],
  solar_energy_today: ["sensor.batteriespeicher_solarertrag_heute", "Batteriespeicher Solarertrag heute", "12.4", W("kWh", "energy", "total_increasing")],
  battery_energy_in: ["sensor.batteriespeicher_energie_geladen", "Batteriespeicher geladen", "4.1", W("kWh", "energy", "total_increasing")],
  battery_energy_out: ["sensor.batteriespeicher_energie_entladen", "Batteriespeicher entladen", "2.7", W("kWh", "energy", "total_increasing")],
  grid_to_battery_energy: ["sensor.batteriespeicher_netzladeenergie", "Batteriespeicher aus dem Netz", "0", W("kWh", "energy", "total_increasing")],
  grid_power: ["sensor.stromzaehler_leistung", "Stromzähler Leistung", "0", W("W", "power")],
  grid_import_power: ["sensor.stromzaehler_bezugsleistung", "Stromzähler Bezug", "0", W("W", "power")],
  grid_export_power: ["sensor.stromzaehler_einspeiseleistung", "Stromzähler Einspeisung", "200", W("W", "power")],
  grid_import: ["sensor.stromzaehler_bezug_energie", "Stromzähler Bezug gesamt", "5.2", W("kWh", "energy", "total_increasing")],
  grid_export: ["sensor.stromzaehler_einspeisung_energie", "Stromzähler Einspeisung gesamt", "3.8", W("kWh", "energy", "total_increasing")],
  home_consumption: ["sensor.hausverbrauch", "Hausverbrauch", "3578", W("W", "power")],
};

const PEOPLE = [
  { id: "person.parent_a", name: "Parent A", state: "home", attrs: { latitude: 52.52, longitude: 13.405 } },
  { id: "person.parent_b", name: "Parent B", state: "home", attrs: { latitude: 52.52, longitude: 13.405 } },
];

/** Every generic entity, by id: { id, name, state, attrs }. */
export const CATALOGUE = new Map(
  [
    ...LIGHTS, ...MEDIA, VACUUM, ...VACUUM_SENSORS.map(([, e]) => e), ...PEOPLE,
    ...Object.values(VEHICLE).map(([id, name, state, attrs]) => ({ id, name: `${VEHICLE_NAME} ${name}`, state, attrs })),
    ...Object.values(ENERGY).map(([id, name, state, attrs]) => ({ id, name, state, attrs })),
  ].map((e) => [e.id, e]),
);
/** Entities mock HA always serves, referenced or not. */
export const ALWAYS = PEOPLE.map((p) => p.id);

/** A display name for a generic id: the catalogue's, or one made from the slug. */
export function friendlyName(id) {
  const known = CATALOGUE.get(id);
  if (known) return known.name;
  const slug = id.split(".")[1] ?? id;
  return slug.replace(/_/g, " ").replace(/\b\p{L}/gu, (c) => c.toUpperCase());
}

/** Every entity id in a JSON-ish value, in document order. */
export function entityIdsIn(node, out = []) {
  if (typeof node === "string") { if (ENTITY_RE.test(node)) out.push(node); }
  else if (Array.isArray(node)) node.forEach((v) => entityIdsIn(v, out));
  else if (node && typeof node === "object") Object.values(node).forEach((v) => entityIdsIn(v, out));
  return out;
}

/** Replace every string in `node` that is a key of `map` (deep copy). */
export function mapStrings(node, map) {
  if (typeof node === "string") return map.has(node) ? map.get(node) : node;
  if (Array.isArray(node)) return node.map((v) => mapStrings(v, map));
  if (node && typeof node === "object") return Object.fromEntries(Object.entries(node).map(([k, v]) => [k, mapStrings(v, map)]));
  return node;
}

/**
 * The real → generic entity id map.
 *
 *   ha        settings.home_assistant value
 *   vehicles  [{ config }] rows of public.vehicles
 *   media     [{ config }] rows of public.media_players, in order
 *   others    every other entity id seen (catalogue items, ...), in order
 *
 * Roles first (the car's and the energy setup's config fields, the vacuum and
 * whatever is named after it), then lamps and media players from their pools,
 * then a numbered "Gerät" for anything else.
 */
export function buildEntityMap({ ha = {}, vehicles = [], media = [], others = [] }) {
  const map = new Map();
  const taken = new Set();
  const give = (real, generic) => {
    if (map.has(real) || !ENTITY_RE.test(real)) return;
    let id = generic;
    for (let n = 2; taken.has(id); n++) id = `${generic}_${n}`;
    map.set(real, id); taken.add(id);
  };
  for (const cfg of [ha.tesla_config, ...vehicles.map((v) => v.config)]) {
    for (const [field, real] of Object.entries(cfg ?? {})) {
      if (typeof real !== "string") continue;
      const role = VEHICLE[field];
      give(real, role ? role[0] : `${real.split(".")[0]}.e_auto_${field}`);
    }
  }
  const energy = ha.energy_config ?? {};
  for (const [field, real] of Object.entries(energy)) {
    if (typeof real !== "string") continue;
    const role = ENERGY[field];
    give(real, role ? role[0] : `${real.split(".")[0]}.batteriespeicher_${field}`);
  }
  for (const list of [energy.power_chart_entities, energy.energy_chart_entities]) {
    for (const e of list ?? []) if (e?.entity_id) give(e.entity_id, `${e.entity_id.split(".")[0]}.energie_${map.size + 1}`);
  }

  const all = [...entityIdsIn(ha.rooms_config ?? {}), ...entityIdsIn(ha), ...vehicles.flatMap((v) => entityIdsIn(v.config)), ...media.flatMap((m) => entityIdsIn(m.config)), ...others];
  // The vacuum, and every entity named after it (its battery, status, …).
  for (const vac of new Set(all.filter((id) => id.startsWith("vacuum.")))) {
    const prefix = vac.split(".")[1];
    give(vac, VACUUM.id);
    for (const id of all) {
      const [domain, obj] = id.split(".");
      if (domain === "vacuum" || !obj.startsWith(`${prefix}_`)) continue;
      const rest = obj.slice(prefix.length + 1);
      const role = VACUUM_SENSORS.find(([re]) => re.test(rest));
      give(id, role ? role[1].id : `${domain}.saugroboter_${rest.split("_").length}`);
    }
  }
  let li = 0, mi = 0, gi = 0;
  for (const m of media) for (const id of entityIdsIn(m.config)) give(id, MEDIA[mi++]?.id ?? `media_player.player_${mi}`);
  for (const id of all) {
    if (map.has(id)) continue;
    const domain = id.split(".")[0];
    if (domain === "light") give(id, LIGHTS[li++]?.id ?? `light.lamp_${li}`);
    else if (domain === "media_player") give(id, MEDIA[mi++]?.id ?? `media_player.player_${mi}`);
    else if (domain === "person") give(id, PEOPLE[0].id);
    else give(id, `${domain}.geraet_${++gi}`);
  }
  return map;
}

/** Real room names, in order → generic rooms that share no name with any real one. */
export function buildRoomMap(realRooms, avoid = []) {
  const bad = new Set([...realRooms, ...avoid].map((s) => String(s).toLowerCase()));
  const pool = ROOMS.filter(([name]) => !bad.has(name.toLowerCase()));
  const map = new Map();
  for (const r of realRooms) {
    if (map.has(r)) continue;
    const [name, icon] = pool[map.size] ?? [`Raum ${map.size + 1}`, "home"];
    map.set(r, { name, icon });
  }
  return map;
}

/** Names a generic pick must not collide with (case-insensitive). */
export const GENERIC_NAMES = () => [
  ...ROOMS.map(([n]) => n), ...CAMERAS, VEHICLE_NAME, ...[...CATALOGUE.values()].map((e) => e.name),
];
