import { physicalProfiles, type DeviceProfile } from './catalog-data.ts';
import { z } from 'zod';

export type SwitchBotKind = 'physical' | 'ir';

const physical = new Map<string, DeviceProfile>();
for (const profile of physicalProfiles) {
  for (const model of profile.models) physical.set(model.toLowerCase(), profile);
}

// Virtual remotes appear in a different list and have no status readback. The
// v1.1 list does not enumerate learned button names, so never guess those.
const ir = new Map<string, DeviceProfile>();
const power = { turnOn: 'default', turnOff: 'default' };
function remote(models: string[], commands: Record<string, string> = {}) {
  const profile = { models, fields: [], commands: { ...power, ...commands } };
  for (const model of models) ir.set(model.toLowerCase(), profile);
}
remote(['TV', 'IPTV', 'Streamer', 'IPTV/Streamer', 'Set Top Box'], {
  SetChannel: 'channel number', volumeAdd: 'default', volumeSub: 'default', channelAdd: 'default', channelSub: 'default',
});
remote(['Air Conditioner'], { setAll: 'air conditioner settings' });
remote(['Fan'], { swing: 'default', timer: 'default', lowSpeed: 'default', middleSpeed: 'default', highSpeed: 'default' });
remote(['Light'], { brightnessUp: 'default', brightnessDown: 'default' });
const playback = {
  setMute: 'default', FastForward: 'default', Rewind: 'default', Next: 'default', Previous: 'default',
  Pause: 'default', Play: 'default', Stop: 'default',
};
remote(['DVD', 'DVD Player'], playback);
remote(['Speaker'], { ...playback, volumeAdd: 'default', volumeSub: 'default' });
remote(['Projector', 'Air Purifier', 'Water Heater', 'Robot Vacuum Cleaner']);

export function deviceProfile(type: string, kind: SwitchBotKind) {
  return (kind === 'physical' ? physical : ir).get(type.toLowerCase());
}

const parameterHints: Record<string, string> = {
  'RGB': 'red:green:blue, each integer 0..255',
  'curtain position': '0,mode,position (mode: 0 performance, 1 silent, ff default; position: 0 open to 100 closed)',
  'blind position': 'up;position or down;position (even integer 0 closed to 100 open)',
  'relay mode': 'channel;mode (channel: 1 or 2; mode: 0..3)',
  'humidifier mode': 'auto or an integer 0..103 (101 low, 102 medium, 103 high)',
  'channel number': 'a nonnegative integer channel number',
  'air conditioner settings': 'temperature Celsius (integer 16..30),mode,fan,power (mode: 0/1 auto, 2 cool, 3 dry, 4 fan, 5 heat; fan: 1 auto, 2 low, 3 medium, 4 high; power: on/off), e.g. 26,2,1,on',
  'vacuum and mop cycle': 'JSON text with action sweep or sweep_mop, e.g. {"action":"sweep","param":{"fanLevel":1,"waterLevel":1,"times":1}} (fan 1..4, water 1..2, times positive integer)',
  'vacuum cycle': 'JSON text with action sweep or mop, e.g. {"action":"sweep","param":{"fanLevel":1,"times":1}} (fan 1..4, times positive integer)',
  'purifier mode': 'JSON text {"mode":2} (1 fan, 2 auto, 3 sleep, 4 pet); mode 1 can include fanGear 1..3',
  'evaporative humidifier mode': 'JSON text {"mode":5,"targetHumidify":50} (mode 1..8, target humidity 0..100%)',
};

export function describeParameter(spec: string) {
  return parameterHints[spec] ?? spec;
}
function integer(value: string, min: number, max: number) {
  return /^(0|[1-9]\d*)$/.test(value) && Number(value) >= min && Number(value) <= max;
}

const cycle = z.object({fanLevel: z.int().min(1).max(4), times: z.int().min(1).max(2_639_999)}).strict();
const objectParameters = new Map<string, z.ZodType>([
  ['vacuum cycle', z.object({action: z.enum(['sweep', 'mop']), param: cycle}).strict()],
  ['vacuum and mop cycle', z.object({
    action: z.enum(['sweep', 'sweep_mop']), param: cycle.extend({waterLevel: z.int().min(1).max(2)}),
  }).strict()],
  ['purifier mode', z.object({mode: z.int().min(1).max(4), fanGear: z.int().min(1).max(3).optional()})
    .strict().refine(p => p.fanGear === undefined || p.mode === 1)],
  ['evaporative humidifier mode', z.object({mode: z.int().min(1).max(8), targetHumidify: z.int().min(0).max(100)}).strict()],
]);

export function commandParameter(spec: string, value: string): unknown {
  if (value.length > 160 || value.trim() !== value) return undefined;
  const object = objectParameters.get(spec);
  if (!object) return validScalar(spec, value) ? value : undefined;
  try {
    const result = object.safeParse(JSON.parse(value));
    return result.success ? result.data : undefined;
  } catch { return undefined; }
}

function validScalar(spec: string, value: string) {
  if (value.length > 80) return false;
  const range = /^(\d+)\.\.(\d+)$/.exec(spec);
  if (range) return integer(value, Number(range[1]), Number(range[2]));
  switch (spec) {
    case 'RGB': {
      const rgb = value.split(':');
      return rgb.length === 3 && rgb.every(part => integer(part, 0, 255));
    }
    case 'curtain position': {
      const match = /^0,(?:0|1|ff),(\d+)$/.exec(value);
      return !!match && integer(match[1], 0, 100);
    }
    case 'blind position': {
      const match = /^(?:up|down);(\d+)$/.exec(value);
      return !!match && integer(match[1], 0, 100) && Number(match[1]) % 2 === 0;
    }
    case 'relay mode': return /^[12];[0-3]$/.test(value);
    case 'humidifier mode': return value === 'auto' || integer(value, 0, 103);
    case 'channel number': return integer(value, 0, Number.MAX_SAFE_INTEGER);
    case 'air conditioner settings': {
      const match = /^(\d{2}),[0-5],[1-4],(?:on|off)$/.exec(value);
      return !!match && integer(match[1], 16, 30);
    }
    default: return spec.split('|').includes(value);
  }
}
