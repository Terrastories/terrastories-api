/**
 * Reads what the signed-in comparison (#433) uses from V2's answers. Pure:
 * JSON in, checked values out. A field without its expected format throws a
 * LayoutError with a fixed text, so that no unchecked value reaches a record.
 *
 * Names leave this module only for comparison in memory.
 */
import { demand, isId } from './v1-pages.js';

type Json = Record<string, unknown>;

export interface V2File {
  fileId: string;
  /** Only story files state it. In memory only. */
  name?: string;
}

export interface V2Story {
  id: number;
  /** Mapped: V1 shows it on maps, which needs a latitude or a longitude. */
  places: Array<{ id: number; mapped: boolean }>;
  speakers: Array<{ id: number; name: string }>;
  interviewer: { id: number; name: string } | null;
  /**
   * The id of the interview place when the caller may open the place (#494).
   * A caller who gets its name only cannot, and it is null: no map shows it.
   */
  interviewLocation: number | null;
  files: V2File[];
  links: number[];
}

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

const objectOf = (value: unknown): Json => {
  demand(
    typeof value === 'object' && value !== null && !Array.isArray(value),
    'not an object'
  );
  return value as Json;
};
const listOf = (value: unknown): Json[] => {
  demand(Array.isArray(value), 'not a list');
  return value.map(objectOf);
};
const idOf = (row: Json): number => {
  demand(isId(row.id), 'a row without an id');
  return row.id;
};
const nameOf = (row: Json): string => {
  demand(typeof row.name === 'string', 'a row without a name');
  return row.name;
};
const personOf = (row: Json) => ({ id: idOf(row), name: nameOf(row) });
const coordinate = (value: unknown) => {
  demand(value === null || typeof value === 'number', 'not a coordinate');
  return value;
};
const fileOf = (value: unknown): V2File => {
  const { fileId, originalName } = objectOf(value);
  demand(typeof fileId === 'string' && UUID.test(fileId), 'not a file id');
  return {
    fileId,
    ...(typeof originalName === 'string' ? { name: originalName } : {}),
  };
};
const maybe = <T>(value: unknown, read: (value: unknown) => T): T | null => {
  demand(value !== undefined, 'a field is missing');
  return value === null ? null : read(value);
};

export const v2Ids = (rows: unknown): number[] => listOf(rows).map(idOf);

export function v2Story(value: unknown): V2Story {
  const row = objectOf(value);
  return {
    id: idOf(row),
    places: listOf(row.places).map((place) => {
      const at = [coordinate(place.latitude), coordinate(place.longitude)];
      return { id: idOf(place), mapped: at.some((value) => value !== null) };
    }),
    speakers: listOf(row.speakers).map(personOf),
    interviewer: maybe(row.interviewer, (person) => personOf(objectOf(person))),
    interviewLocation: maybe(row.interviewLocation, (value) => {
      const place = objectOf(value);
      if (Object.hasOwn(place, 'id')) return idOf(place);
      // A name and nothing else: the caller may not open the place (#494).
      nameOf(place);
      demand(Object.keys(place).length === 1, 'more than a name');
      return null;
    }),
    files: listOf(row.attachments).map(fileOf),
    links: v2Ids(row.externalMediaLinks),
  };
}

/** The points that V2 gives a story's own map. */
export const v2Points = (value: unknown): number[] =>
  v2Ids(objectOf(value).points);

export function v2Place(value: unknown) {
  const row = objectOf(value);
  return {
    photos: listOf(row.photos).map(fileOf),
    audio: maybe(row.placenameAudio, fileOf),
  };
}

export function v2Speaker(value: unknown) {
  const row = objectOf(value);
  return {
    photo: maybe(row.photo, fileOf),
    birthDate: maybe(row.birthDate, (date) => {
      demand(
        typeof date === 'string' && /^\d{4,}-\d\d-\d\d$/.test(date),
        'not a date'
      );
      return date;
    }),
    birthplace: maybe(row.birthplace, (place) => nameOf(objectOf(place))),
  };
}

/** Name, and the places and speakers that the story filters offer. */
export function v2Community(value: unknown) {
  const row = objectOf(value);
  const filters = listOf(row.filters);
  const offered = (category: string) =>
    v2Ids(
      filters
        .filter((option) => option.category === category)
        .map((option) => ({ id: option.value }))
    );
  return {
    name: nameOf(row),
    places: offered('place'),
    speakers: offered('speaker'),
  };
}
