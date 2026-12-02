import { collection, getDocs } from "firebase/firestore";
import { Marker, Popup } from "maplibre-gl";
import { db } from "./firebaseConfig.js";
import { loadFloorFeatures, roomAnchor } from "./floorPlan.js";
import { enablePinHold } from "./mobileInteractions.js";

const mapStates = new WeakMap();
const washroomIcon = `<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
  <circle cx="7" cy="4" r="2"/><circle cx="17" cy="4" r="2"/>
  <path d="M4 7h6v7H8.5v7h-3v-7H4zM15 7h4l3 9h-3.5v5h-3v-5H12z"/>
</svg>`;
const studyRoomIcon = `<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
  <path d="M12 6.5C10.2 5 7.6 4.5 4 4.5v13c3.6 0 6.2.5 8 2 1.8-1.5 4.4-2 8-2v-13c-3.6 0-6.2.5-8 2zm-1 10.6c-1.6-.8-3.6-1.2-5-1.3V6.5c2 .1 3.7.5 5 1.4zm7-1.3c-1.4.1-3.4.5-5 1.3V7.9c1.3-.9 3-1.3 5-1.4z"/>
</svg>`;
const diningIcons = {
  cafe: new URL("/img/cafe-icon.svg", import.meta.url).href,
  restaurant: new URL("/img/restaurant-icon.svg", import.meta.url).href,
};

function stateFor(map) {
  if (!mapStates.has(map)) {
    mapStates.set(map, {
      records: [], buildingId: null, floorId: "f1", defaultFloorId: "f1", enabled: new Set(),
    });
  }
  return mapStates.get(map);
}

export function setMapFilter(map, type, enabled) {
  const state = stateFor(map);
  if (enabled) state.enabled.add(type);
  else state.enabled.delete(type);
  renderVisibility(state);
}

export function setDefaultFilterFloor(map, level) {
  const state = stateFor(map);
  state.defaultFloorId = `f${level}`;
  renderVisibility(state);
}

export function updateMapFilterVisibility(map, buildingId = null, level = 1) {
  const state = stateFor(map);
  state.buildingId = buildingId;
  state.floorId = `f${level}`;
  renderVisibility(state);
}

function renderVisibility(state) {
  const diningAtLocation = new Map();
  for (const record of state.records) {
    const floorId = record.buildingId === state.buildingId ? state.floorId : state.defaultFloorId;
    // A place picked by clicking the map stays shown even when its filter is off.
    const hidden = record !== state.selectedRecord && (!state.enabled.has(record.filter) || (record.isVisible
      ? !record.isVisible(state) : record.floorId != null && record.floorId !== floorId));
    record.marker.getElement().hidden = hidden;
    if (hidden && record.marker.getPopup()?.isOpen()) record.marker.togglePopup();
    // Pins of the same kind at the same spot are spread side by side.
    if (!hidden && (record.filter === "dining" || record.spread)) {
      const key = `${record.filter}:${record.marker.getLngLat().toArray().join(",")}`;
      if (!diningAtLocation.has(key)) diningAtLocation.set(key, []);
      diningAtLocation.get(key).push(record.marker);
    }
  }
  for (const markers of diningAtLocation.values()) {
    markers.forEach((marker, index) => marker.setOffset([(index - (markers.length - 1) / 2) * 34, 0]));
  }
  if (state.enabled.has("studyroom")) placeStudyRooms(state);
}

// Clicking the map where a filter place is (a washroom, dining venue, or study
// room) opens that place instead of the plain building or room.
const placeActions = new WeakMap();
const tapRadius = 30;

function inRing(ring, [x, y]) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

export function selectFilterPlaceAt(map, { building = null, level = null, room = null, lngLat }) {
  const state = stateFor(map);
  const floorId = level ? `f${level}` : state.defaultFloorId;
  const candidates = state.records.filter(record => placeActions.has(record.marker)
    && (!building || record.buildingId === building.id)
    && (record.floorId == null || record.floorId === floorId));
  let match = null;
  if (room) {
    const roomName = String(room.properties?.name ?? "").trim().toLowerCase();
    const ring = room.geometry?.type === "Polygon" ? room.geometry.coordinates[0] : null;
    match = candidates.find(record => record.roomId && record.roomId.toLowerCase() === roomName)
      ?? candidates.find(record => record.exact && ring && inRing(ring, record.marker.getLngLat().toArray()));
    // A study room found by number gets its pin moved onto the room.
    if (match && !match.exact) {
      match.marker.setLngLat(roomAnchor(room));
      match.exact = true;
    }
  }
  if (!match) {
    const click = map.project(lngLat);
    let best = tapRadius;
    for (const record of candidates) {
      if (!record.exact) continue;
      const distance = click.dist(map.project(record.marker.getLngLat()));
      if (distance <= best) {
        best = distance;
        match = record;
      }
    }
  }
  if (!match) return false;
  showRecord(state, match);
  return true;
}

function showRecord(state, record) {
  const { marker } = record;
  state.selectedRecord = record;
  if (!marker.selectionWatched) {
    marker.selectionWatched = true;
    // Let a filtered-out pin hide again once its popup closes for good.
    marker.getPopup().on("close", () => setTimeout(() => {
      if (state.selectedRecord !== record || marker.getPopup().isOpen()) return;
      state.selectedRecord = null;
      renderVisibility(state);
    }));
  }
  renderVisibility(state);
  placeActions.get(marker)();
}

function placeTypeLabel(record, type) {
  if (type === "washroom") return "Washroom";
  if (type === "parking") return "Parking lot";
  const kind = type === "cafe" ? "Café" : "Restaurant";
  return typeof record.category === "string" && record.category.trim() ? `${kind} · ${record.category.trim()}` : kind;
}

function placeDetails(record, type) {
  const details = Array.isArray(record.details)
    ? record.details.filter(detail => typeof detail === "string" && detail.trim()).map(detail => detail.trim())
    : [];
  if (type !== "parking" && typeof record.buildingId === "string") {
    const floor = typeof record.floorId === "string" ? `, floor ${record.floorId.replace(/^f/, "")}` : "";
    details.unshift(`${record.buildingId.toUpperCase()}${floor}`);
  }
  return details;
}

function createMarker(record, type, coordinates) {
  const isWashroom = type === "washroom";
  const element = document.createElement("button");
  const label = type === "parking" ? record.name : [record.name || `Washroom ${record.roomId || ""}`, record.category,
    record.buildingId.toUpperCase(), record.floorId]
    .filter(Boolean).join(" · ");
  element.className = isWashroom ? "washroom-marker" : "dining-marker";
  element.hidden = true;
  element.type = "button";
  element.title = label;
  element.setAttribute("aria-label", label);
  if (isWashroom) {
    element.innerHTML = washroomIcon;
  } else {
    const icon = document.createElement("img");
    icon.src = type === "parking" ? "/img/parking-icon.svg" : diningIcons[type];
    icon.alt = "";
    icon.width = 18;
    icon.height = 18;
    element.append(icon);
  }

  const marker = new Marker({ element, anchor: "center" }).setLngLat(coordinates);
  marker.setPopup(new Popup({
    offset: 18, focusAfterOpen: false, className: "filter-pin-popup",
  }).setText(label));
  if (type === "parking") {
    const content = document.createElement("div");
    const title = document.createElement("strong");
    title.textContent = label;
    content.append(title);
    const details = Array.isArray(record.details)
      ? record.details.filter(detail => typeof detail === "string" && detail.trim())
      : [];
    if (details.length) {
      const list = document.createElement("ul");
      list.className = "mb-0 ps-3";
      for (const detail of details) {
        const item = document.createElement("li");
        item.textContent = detail;
        list.append(item);
      }
      content.append(list);
    }
    marker.getPopup().setDOMContent(content);
  }
  // Clicking (or holding, on touch screens) opens the place in the details sheet.
  const name = type === "parking" ? record.name
    : record.name || `Washroom ${record.roomId || ""}`.trim();
  const showPlace = () => window.dispatchEvent(new CustomEvent("show-map-place", { detail: {
    marker, name, type: placeTypeLabel(record, type), details: placeDetails(record, type),
    buildingId: type === "parking" ? record.id : record.buildingId,
    floorId: type === "parking" ? null : record.floorId ?? null,
    isBuilding: type === "parking",
  } }));
  if (type !== "parking") placeActions.set(marker, showPlace);
  enablePinHold(element, showPlace);
  element.addEventListener("keypress", event => event.stopImmediatePropagation(), true);
  element.addEventListener("click", event => {
    event.stopPropagation();
    showPlace();
  });
  return marker;
}

// Load each collection independently so one failed read cannot hide the other.
export function setupMapFilters(campusMap, buildingsReady) {
  return Promise.all([
    loadMarkers(campusMap, "washrooms"),
    loadMarkers(campusMap, "dining"),
    loadParkingMarkers(campusMap, buildingsReady),
    loadStudyRoomMarkers(campusMap, buildingsReady),
  ]);
}

function attachMarker({ map, trackPopup }, marker) {
  trackPopup(marker.addTo(map).getPopup());
}

async function loadParkingMarkers(campusMap, buildingsReady) {
  const { map, mapReady } = campusMap;
  try {
    const [buildings] = await Promise.all([buildingsReady, mapReady]);
    const state = stateFor(map);
    for (const building of buildings) {
      if (typeof building.type !== "string" || building.type.trim().toLowerCase() !== "parking") continue;
      const [latitude, longitude] = building.center;
      const marker = createMarker(building, "parking", [longitude, latitude]);
      attachMarker(campusMap, marker);
      state.records.push({ filter: "parking", marker });
    }
    renderVisibility(state);
  } catch (error) {
    console.error("Could not load parking markers:", error);
  }
}

async function loadMarkers({ map, mapReady, trackPopup }, collectionName) {
  const state = stateFor(map);
  try {
    const [snapshot] = await Promise.all([getDocs(collection(db, collectionName)), mapReady]);
    for (const record of state.records) {
      if (record.collectionName === collectionName) record.marker.remove();
    }
    state.records = state.records.filter(record => record.collectionName !== collectionName);
    snapshot.forEach(doc => {
      const record = doc.data();
      const type = collectionName === "washrooms" ? "washroom" : record.type;
      const { latitude, longitude } = record.location ?? {};
      if (typeof record.buildingId !== "string"
          || (type === "washroom" && typeof record.floorId !== "string")
          || (collectionName === "dining" && (!Object.hasOwn(diningIcons, type)
            || typeof record.name !== "string" || !record.name.trim()
            || (record.floorId != null && typeof record.floorId !== "string")))
          || !Number.isFinite(latitude) || !Number.isFinite(longitude)
          || Math.abs(latitude) > 90 || Math.abs(longitude) > 180) {
        console.warn(`Skipping invalid map marker ${doc.ref.path}`);
        return;
      }
      const marker = createMarker(record, type, [longitude, latitude]);
      attachMarker({ map, trackPopup }, marker);
      const filter = collectionName === "washrooms" ? "washroom" : "dining";
      state.records.push({
        collectionName, filter, buildingId: record.buildingId, floorId: record.floorId ?? null, marker,
        roomId: typeof record.roomId === "string" ? record.roomId.trim() : null, exact: true,
      });
    });
    renderVisibility(state);
  } catch (error) {
    console.error(`Could not load ${collectionName} from Firebase:`, error);
  }
}

const floorNumber = floorId => floorId.replace(/^f/, "");

function studyRoomDetails(room) {
  const details = [`${room.buildingName}, floor ${floorNumber(room.floorId)}`];
  if (room.capacity) details.push(`Seats ${room.capacity}`);
  details.push(room.bookingUrl ? { text: "Book this room", href: room.bookingUrl } : "No booking needed");
  return details;
}

function studyRoomMarker(room, coordinates) {
  const label = `${room.buildingName} ${room.roomId}`;
  const element = document.createElement("button");
  element.type = "button";
  element.className = "studyroom-marker";
  element.hidden = true;
  element.title = `Study room ${label}`;
  element.setAttribute("aria-label", `Study room ${label}`);
  element.innerHTML = studyRoomIcon;
  const marker = new Marker({ element, anchor: "center" }).setLngLat(coordinates);
  marker.setPopup(new Popup({ offset: 18, focusAfterOpen: false, className: "filter-pin-popup" })
    .setText(`Study room ${label}`));
  const showPlace = () => window.dispatchEvent(new CustomEvent("show-map-place", { detail: {
    marker, name: label, type: "Study room", details: studyRoomDetails(room),
    buildingId: room.buildingId, floorId: room.floorId, isBuilding: false,
  } }));
  placeActions.set(marker, showPlace);
  enablePinHold(element, showPlace);
  element.addEventListener("keypress", event => event.stopImmediatePropagation(), true);
  element.addEventListener("click", event => {
    event.stopPropagation();
    showPlace();
  });
  return marker;
}

function isStudyRoom(record) {
  return typeof record.buildingId === "string" && typeof record.roomId === "string" && record.roomId.trim() !== ""
    && typeof record.floorId === "string" && /^f\d+$/.test(record.floorId)
    && (record.capacity == null || (Number.isInteger(record.capacity) && record.capacity > 0))
    && (record.bookingUrl == null || (typeof record.bookingUrl === "string" && record.bookingUrl.startsWith("https://")));
}

async function loadStudyRoomMarkers(campusMap, buildingsReady) {
  const { map, mapReady } = campusMap;
  const state = stateFor(map);
  try {
    const [snapshot, buildings] = await Promise.all([getDocs(collection(db, "studyrooms")), buildingsReady, mapReady]);
    state.studyRoomFloors = new Map();
    snapshot.forEach(doc => {
      const record = doc.data();
      const building = isStudyRoom(record) && buildings.find(building => building.id === record.buildingId);
      if (!building) {
        console.warn(`Skipping invalid study room ${doc.ref.path}`);
        return;
      }
      const room = { ...record, roomId: record.roomId.trim(), buildingName: building.name };
      const marker = studyRoomMarker(room, [building.center[1], building.center[0]]);
      attachMarker(campusMap, marker);
      const { buildingId, floorId } = room;
      const studyRecord = {
        filter: "studyroom", spread: true, marker, buildingId, floorId, roomId: room.roomId, exact: false,
        isVisible: current => current.buildingId !== buildingId || current.floorId === floorId,
      };
      state.records.push(studyRecord);
      const key = `${buildingId}/${floorId}`;
      if (!state.studyRoomFloors.has(key)) state.studyRoomFloors.set(key, { buildingId, floorId, rooms: [] });
      state.studyRoomFloors.get(key).rooms.push({ room, marker, record: studyRecord });
    });
    renderVisibility(state);
  } catch (error) {
    console.error("Could not load studyrooms from Firebase:", error);
  }
}

function placeStudyRooms(state) {
  if (!state.studyRoomFloors || state.studyRoomsPlaced) return;
  state.studyRoomsPlaced = true;
  for (const { buildingId, floorId, rooms } of state.studyRoomFloors.values()) {
    loadFloorFeatures(buildingId, Number(floorNumber(floorId))).then(features => {
      const byName = new Map(features.map(feature =>
        [String(feature.properties?.name ?? "").trim().toLowerCase(), feature]));
      for (const { room, marker, record } of rooms) {
        const feature = byName.get(room.roomId.toLowerCase());
        const point = feature ? roomAnchor(feature) : null;
        if (point?.every(Number.isFinite)) {
          marker.setLngLat(point);
          record.exact = true;
        } else console.warn(`Study room ${buildingId} ${room.roomId} is not on the ${floorId} floor plan`);
      }
      renderVisibility(state);
    }, () => console.warn(`No floor plan for ${buildingId} ${floorId}; study rooms stay at the building centre`));
  }
}