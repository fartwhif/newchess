import { sceneNameFromPermutation, type NamePermutation } from "./names.js";

export type EnvironmentId = "wood" | "observatory" | "model";

export interface EnvironmentDefinition {
  id: EnvironmentId;
  label: string;
  description: string;
  background: string;
  fog: string;
  light: string;
  dark: string;
  whitePiece: string;
  blackPiece: string;
  accent: string;
  ground: string;
}

export const ENVIRONMENTS: EnvironmentDefinition[] = [
  {
    id: "wood",
    label: "Carved wood table",
    description: "Walnut, ivory and brass. A physical club table.",
    background: "#17110d",
    fog: "#17110d",
    light: "#fff1d6",
    dark: "#4b2418",
    whitePiece: "#e8d4ae",
    blackPiece: "#211713",
    accent: "#d6a84f",
    ground: "#2b1a13",
  },
  {
    id: "observatory",
    label: "Midnight observatory",
    description: "Charcoal, pale stone and copper under a night sky.",
    background: "#080d18",
    fog: "#080d18",
    light: "#c9d8f2",
    dark: "#111b2d",
    whitePiece: "#dce5ee",
    blackPiece: "#111722",
    accent: "#c98455",
    ground: "#0c1422",
  },
  {
    id: "model",
    label: "Architectural model",
    description: "Limestone, graphite and orange in a studio light.",
    background: "#e8e4dc",
    fog: "#e8e4dc",
    light: "#fffdf7",
    dark: "#aaa49a",
    whitePiece: "#f4f0e8",
    blackPiece: "#292b2c",
    accent: "#e76f51",
    ground: "#d5d0c7",
  },
];

export function environmentFromPermutation(permutation: NamePermutation): EnvironmentDefinition {
  const index = (permutation.adjective * 100 + permutation.place) % ENVIRONMENTS.length;
  return ENVIRONMENTS[index];
}

/** The GitHub-hosted scene paired with a known table-name permutation. */
export function sceneUrlFromPermutation(permutation: NamePermutation): string {
  return `https://media.githubusercontent.com/media/fartwhif/chess-scenes/main/images_small/${sceneNameFromPermutation(permutation)}`;
}

export function readStoredPreference(key: string): string | null {
  try {
    return sessionStorage.getItem(key);
  } catch {
    return null;
  }
}

export function writeStoredPreference(key: string, value: string): void {
  try {
    sessionStorage.setItem(key, value);
  } catch {
    // The current tab still works when storage is unavailable.
  }
}
