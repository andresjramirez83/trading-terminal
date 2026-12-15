// src/chart/ChartSettingsTypes.ts

export type ChartSessionBandKey = "premarket" | "regular" | "afterHours";

export type ChartSettings = {
  gridVisible: boolean;
  crosshairVisible: boolean;

  sessionBands: {
    enabled: boolean;
    premarket: boolean;
    regular: boolean;
    afterHours: boolean;
    opacity: number;
    separators?: boolean;
    premarketColor?: string;
    regularColor?: string;
    afterHoursColor?: string;
    closedColor?: string;
  };

  atrExpansion: {
    enabled: boolean;
    length: number;
    multiplier: number;
    color: string;
  };
};

export const DEFAULT_CHART_SETTINGS: ChartSettings = {
  gridVisible: true,
  crosshairVisible: true,

  sessionBands: {
    enabled: false,
    premarket: true,
    regular: false,
    afterHours: true,
    opacity: 0.08,
    separators: false,
    premarketColor: "#3b82f6",
    regularColor: "#94a3b8",
    afterHoursColor: "#a855f7",
    closedColor: "#c0c0c0",
  },

  atrExpansion: {
    enabled: false,
    length: 14,
    multiplier: 1.5,
    color: "#f59e0b",
  },
};

export function normalizeChartSettings(
  value: Partial<ChartSettings> | null | undefined,
): ChartSettings {
  return {
    ...DEFAULT_CHART_SETTINGS,
    ...(value ?? {}),
    sessionBands: {
      ...DEFAULT_CHART_SETTINGS.sessionBands,
      ...(value?.sessionBands ?? {}),
    },
    atrExpansion: {
      ...DEFAULT_CHART_SETTINGS.atrExpansion,
      ...(value?.atrExpansion ?? {}),
    },
  };
}
