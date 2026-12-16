const EFFORT_LABELS: Record<string, string> = {
  none: '关闭思考',
  minimal: '最小',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '超高',
  max: '最高',
};

const EFFORT_DESCRIPTIONS: Record<string, string> = {
  none: '关闭思考，直接回答。',
  minimal: '使用最小思考预算。',
  low: '轻量思考，优先响应速度。',
  medium: '平衡响应速度与思考深度。',
  high: '深度思考，适合复杂任务。',
  xhigh: '更深层推理，响应更慢。',
  max: '使用最高可用推理能力。',
};

export function effortLabel(level: string): string {
  return EFFORT_LABELS[level] ?? level;
}

export function effortDescription(level: string): string {
  return EFFORT_DESCRIPTIONS[level] ?? level;
}

export function normalizeEffortLevel(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const normalized = value.trim().toLowerCase();
  return normalized || undefined;
}
