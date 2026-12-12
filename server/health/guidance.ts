export const polarHistorySelection = 'For “this week” or “last week”, use get_factor_history with that local calendar interval. Both readers include whole sleep records overlapping the window. Match the intended night by its timestamps. For sleep length, select interval_seconds and the light_sleep, deep_sleep and rem_sleep seconds to distinguish window length from classified sleep. For a physical heart-rate remark at a known time, select polar samples around that time, including nearby samples when a comparison helps. Compare periods only when the same measure and comparable coverage support it.';

export const healthReadSelection = 'A casual remark can be enough to read. When walking feels tiring or effort could affect an everyday choice, consider activity so far even without a fatigue complaint. For sleepiness start with sleep. For repeated tired mornings despite usual sleep, recovery may show a change. For exertion during a particular workout use exercise. Add a category only to answer a specific remaining question. When someone shares excitement figuratively, answer what happened without a health lookup. Continue the conversation even when records are unavailable.';

export const healthPresentation = 'Answer the remark on its own terms. For a health question, lead with the useful observation, using a number when it helps. For other choices, keep the focus on the person’s goal. Do not tack on advice to rest, a wellness question or a measurement disclaimer. If a read adds nothing or sharing is off, respond to what the person said without mentioning the lookup. Explain a gap only if it prevents answering their question. Apply corrections to the subject or period. Use time-aligned samples for a change in heart rate at a particular moment; a daily summary alone cannot establish it.';

export const healthUpdateRead = 'An update ID gives no category, value or significance. Consider which decision is still open and whether fresh evidence could help with the person’s goal. Start with the one category that could matter now. A routine sync alone needs no check-in.';

export const healthUpdatePresentation = 'For an unsolicited check-in, use the measurements internally and describe any relevant change in ordinary words. Keep the figures for a requested answer. Consider whether speaking now preserves a useful option. Stale evidence alone gives no reason to interrupt.';

export const healthCheckIn = 'When an unsolicited message uses Polar evidence, speak only if a meaningful change makes it more useful to interrupt now than later. Stay quiet for routine exercise, weak evidence or a change already mentioned through any response tool. Keep the entire check-in qualitative, without raw step counts, percentages, durations or heart rates.';

export const sleepMetrics = {
  interval_seconds: 'Elapsed seconds from Polar sleep_start_time to sleep_end_time, including interruptions. Use this only for a comparison of recorded windows. Do not report it as hours slept.',
  stages: 'classified_sleep_seconds sums light_sleep, deep_sleep and rem_sleep when all three are available. Use ordinary words for the amount recorded in those stages. unrecognized_sleep_stage is unclassified time. Missing or all-zero stages leave time asleep unknown; the record gives no reason. A longer window alone does not show more sleep or recovery.',
  interruptions: 'total_interruption_duration is recorded awake time within the window. Short (under 90 seconds) and long interruptions contribute to this total. Durations do not count awakenings.',
  continuity: 'Continuity ranges from 1 to 5. Higher means less fragmentation. continuity_class describes the same pattern from 1 (fragmented) to 5 (very continuous).',
  sleep_cycles: 'Polar’s cycle count alone cannot establish recovery or fatigue.',
  sleep_score: 'Polar rates overall sleep on a 1–100 scale.',
  sleep_charge: 'Polar compares the sleep score with the preceding 28 days on a 1–5 scale, with 3 meaning usual.',
} as const;

// Polar AccessLink, Nightly Recharge. Equal codes on different scales need separate keys.
export const recoveryMetrics = {
  averages: 'For the four hours starting 30 minutes after sleep onset, heart_rate_avg is bpm, heart_rate_variability_avg is RMSSD in ms and breathing_rate_avg is breaths per minute. Compare like nights.',
  ans_charge: 'Polar compares these signals with the preceding 28 days on a scale of −10 to +10, with zero near usual.',
  ans_charge_status: 'Relative ANS rating (1 much below usual, 2 below usual, 3 usual, 4 above usual, 5 much above usual).',
  nightly_recharge_status: 'Combined sleep and ANS rating (1 very poor, 2 poor, 3 compromised, 4 OK, 5 good, 6 very good). Avoid counting the components again as independent evidence.',
  interpretation: 'Treat missing or unrecognized ratings as unknown. A repeated decline can help explain what changed overnight. It cannot establish illness, current capacity or a degree of fatigue.',
} as const;

export const activityCoverage = 'Daily totals may be partial. Neither sample nor retrieval time establishes device sync or how far totals extend. For comparisons, check activity_zone_samples and stored_samples_by_source_hour when available (counts by source hour 0–23 before detail reduction). Check clock alignment, gaps and sample density across the same hours. Counts show observations, never intensity or continuous coverage. Skip comparisons without comparable evidence. Never infer spare capacity from gaps or low totals.';
