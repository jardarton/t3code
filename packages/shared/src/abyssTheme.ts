import type { ThemeColors } from "./themePalettes.ts";

const ABYSS = "#0d0a12";
const RAISED = "#16121d";
const HOVER = "#1d1827";
const RULE = "#2b2535";
const INK = "#e9e0cf";
const DIM = "#8c8497";
/** Only for what is alive right now, so never a button or a link. */
export const ULTRAVIOLET = "#ad74ff";
const SMALT = "oklch(0.74 0.055 262)";
const ORPIMENT = "oklch(0.76 0.085 88)";

/** Fork: the mobile clients' default dark palette. */
export const ABYSS_THEME_COLORS: ThemeColors = {
  searchMatchBackground: "#5c4a22",
  searchMatchForeground: INK,
  searchMatchActiveBackground: ORPIMENT,
  searchMatchActiveForeground: ABYSS,
  canvas: ABYSS,
  chrome: ABYSS,
  toolbar: ABYSS,
  toolbarForeground: INK,
  toolbarBorder: RULE,
  toolbarControl: RAISED,
  toolbarControlForeground: INK,
  toolbarControlHover: HOVER,
  surface: RAISED,
  surfaceRaised: RAISED,
  surfaceOverlay: RAISED,
  text: INK,
  textMuted: DIM,
  border: RULE,
  input: RULE,
  focus: ULTRAVIOLET,
  accent: INK,
  accentForeground: ABYSS,
  secondary: RAISED,
  secondaryForeground: INK,
  muted: RAISED,
  mutedForeground: DIM,
  placeholder: DIM,
  secondaryLabel: DIM,
  iconMuted: DIM,
  error: "#e6443a",
  errorForeground: "#f0776d",
  errorSurface: "#2e1216",
  warning: ORPIMENT,
  warningForeground: ORPIMENT,
  warningSurface: "#2a2114",
  update: SMALT,
  updateForeground: SMALT,
  updateSurface: "#1a1c2b",
  accentSurface: HOVER,
  accentSurfaceForeground: INK,
  messageSurface: RAISED,
  messageForeground: INK,
  messageAction: INK,
  messageActionForeground: ABYSS,
  messageActionHover: "#f7f2e6",
  codeBackground: RAISED,
  codeForeground: INK,
  sidebar: "#08060c",
  sidebarForeground: INK,
  sidebarMutedForeground: DIM,
  sidebarControlSurface: RAISED,
  sidebarRowHover: RAISED,
  sidebarRowActive: HOVER,
  sidebarRowSelected: RAISED,
  sidebarBorder: RULE,
  terminalBackground: ABYSS,
  terminalForeground: INK,
  terminalCursor: ULTRAVIOLET,
  terminalSelection: RULE,
  terminalScrollbar: RULE,
  terminalScrollbarHover: "#5a5565",
};

/** Links share the button color, which here is the text color too. */
export const ABYSS_LINK_COLOR = SMALT;
