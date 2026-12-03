// Capability facts from OpenWonderLabs/SwitchBotAPI at 0db92c78b56808f25b74c61535313f44bef4cd91.
// https://github.com/OpenWonderLabs/SwitchBotAPI/tree/0db92c78b56808f25b74c61535313f44bef4cd91/devices
// Alias reference: https://github.com/OpenWonderLabs/switchbot-openapi-cli/blob/3e495db5e2c647708af501838922d38f9631f1da/src/devices/catalog.ts
// Exact inventory types and documented aliases. Only ordinary status fields and
// operations with a validated wire parameter are published to the connected Dot.
export interface DeviceProfile {
  models: string[];
  fields: string[];
  commands: Record<string, string>;
  commandModes?: Record<string, string>;
  fieldModes?: Record<string, string>;
  statusNote?: string;
}

export const physicalProfiles: DeviceProfile[] = [
  {
    models: ["AI Art Frame"],
    fields: ["battery", "displayMode", "version"],
    commands: {next: "default", previous: "default"},
  },
  {
    models: ["AI Art Frame 2", "AI Art Frame Luma"],
    fields: ["battery", "displayMode", "onlineStatus", "version"],
    commands: {next: "default", previous: "default"},
  },
  {
    models: ["AI Hub"],
    fields: ["onlineStatus", "version"],
    commands: {},
  },
  {
    models: ["AI MindClip", "AIMindClip", "Mind Clip", "MindClip"],
    fields: ["battery", "chargingStatus", "hasUntransferredFiles", "recordingStatus", "uploadStatus"],
    commands: {},
  },
  {
    models: ["Air Purifier PM2.5", "Air Purifier Table PM2.5", "Air Purifier Table VOC", "Air Purifier VOC"],
    fields: ["childLock", "mode", "power", "version"],
    commands: {setMode: "purifier mode", turnOff: "default", turnOn: "default"},
  },
  {
    models: ["Battery Circulator Fan", "Standing Circulator Fan", "Standing Fan"],
    fields: ["battery", "chargingStatus", "fanSpeed", "mode", "nightStatus", "oscillation", "power", "version", "verticalOscillation"],
    commands: {closeDelay: "1..36000", setNightLightMode: "off|1|2", setWindMode: "direct|natural|sleep|baby", setWindSpeed: "1..100", turnOff: "default", turnOn: "default"},
  },
  {
    models: ["Battery Circulator Fan 2 Pro"],
    fields: ["chargingStatus", "fanSpeed", "mode", "nightStatus", "onlineStatus", "oscillation", "power", "version", "verticalOscillation"],
    commands: {setNightLightMode: "off|0|1", setWindMode: "direct|natural|sleep|hurricane", setWindSpeed: "1..100", turnOff: "default", turnOn: "default"},
  },
  {
    models: ["Blind Tilt"],
    fields: ["calibrate", "direction", "group", "moving", "slidePosition", "version"],
    commands: {closeDown: "default", closeUp: "default", fullyOpen: "default", setPosition: "blind position"},
  },
  {
    models: ["Bot"],
    fields: ["battery", "deviceMode", "power", "version"],
    commands: {press: "default", turnOff: "default", turnOn: "default"},
    // Customized ON/OFF labels can run different user-defined press sequences.
    // https://support.switch-bot.com/hc/en-us/articles/8702912560407
    commandModes: {press: "pressMode", turnOff: "switchMode", turnOn: "switchMode"},
    fieldModes: {power: "switchMode"},
    statusNote: "A press actuates the Bot once. Switch-mode power reports the Bot's own switch state. The attached appliance has no independent readback here. In customizeMode the assigned sequence is unknown.",
  },
  {
    models: ["Candle Warmer Lamp"],
    fields: ["brightness", "onlineStatus", "power", "version"],
    commands: {setBrightness: "0..100", toggle: "default", turnOff: "default", turnOn: "default"},
  },
  {
    models: ["Ceiling Light", "Ceiling Light Pro"],
    fields: ["brightness", "colorTemperature", "onlineStatus", "power", "version"],
    commands: {setBrightness: "1..100", setColorTemperature: "2700..6500", toggle: "default", turnOff: "default", turnOn: "default"},
  },
  {
    models: ["Circulator Fan"],
    fields: ["fanSpeed", "mode", "nightStatus", "oscillation", "power", "version", "verticalOscillation"],
    commands: {closeDelay: "1..36000", setNightLightMode: "off|1|2", setWindMode: "direct|natural|sleep|baby", setWindSpeed: "1..100", turnOff: "default", turnOn: "default"},
  },
  {
    models: ["Color Bulb"],
    fields: ["brightness", "color", "colorTemperature", "power", "version"],
    commands: {setBrightness: "1..100", setColor: "RGB", setColorTemperature: "2700..6500", toggle: "default", turnOff: "default", turnOn: "default"},
  },
  {
    models: ["Contact Sensor"],
    fields: ["battery", "brightness", "moveDetected", "openState", "version"],
    commands: {},
  },
  {
    models: ["Curtain", "Curtain 3", "Curtain 4", "Curtain3", "Curtain4"],
    fields: ["battery", "calibrate", "group", "moving", "slidePosition", "version"],
    commands: {pause: "default", setPosition: "curtain position", turnOff: "default", turnOn: "default"},
  },
  {
    models: ["Evaporative Humidifier", "Evaporative Humidifier (Auto-refill)", "Humidifier2"],
    fields: ["childLock", "drying", "filterElement", "humidity", "mode", "power", "version"],
    commands: {setMode: "evaporative humidifier mode", turnOff: "default", turnOn: "default"},
  },
  {
    models: ["Floor Cleaning Robot S10", "Floor Cleaning Robot S20", "Robot Vacuum Cleaner S10", "Robot Vacuum Cleaner S20", "S10", "S20"],
    fields: ["battery", "onlineStatus", "taskType", "waterBaseBattery", "workingStatus"],
    commands: {addWaterForHumi: "default", dock: "default", pause: "default", selfClean: "1|2|3", setVolume: "0..100", startClean: "vacuum and mop cycle"},
  },
  {
    models: ["Floor Cleaning Robot S30", "Robot Vacuum Cleaner S30", "S30"],
    fields: ["battery", "onlineStatus", "taskType", "waterBaseBattery", "workingStatus"],
    commands: {dock: "default", pause: "default", selfClean: "1|2|3|4", setVolume: "0..100", startClean: "vacuum and mop cycle"},
  },
  {
    models: ["Floor Lamp"],
    fields: ["brightness", "color", "colorTemperature", "online", "power", "version"],
    commands: {setBrightness: "0..100", setColor: "RGB", setColorTemperature: "2700..6500", toggle: "default", turnOff: "default", turnOn: "default"},
  },
  {
    models: ["Garage Door Opener"],
    fields: ["doorStatus", "online", "version"],
    commands: {},
  },
  {
    models: ["Home Climate Panel"],
    fields: ["battery", "brightness", "humidity", "moveDetected", "temperature", "version"],
    commands: {},
  },
  {
    models: ["Hub 2"],
    fields: ["humidity", "lightLevel", "temperature", "version"],
    commands: {},
  },
  {
    models: ["Hub 3", "Hub 4"],
    fields: ["humidity", "lightLevel", "moveDetected", "onlineStatus", "temperature", "version"],
    commands: {},
  },
  {
    models: ["Human Presence Sensor", "Prensence Sensor", "Presence Sensor"],
    fields: ["Detected", "battery", "lightLevel", "version"],
    commands: {},
  },
  {
    models: ["Humidifier"],
    fields: ["auto", "childLock", "humidity", "lackWater", "nebulizationEfficiency", "power", "sound", "temperature"],
    commands: {setMode: "humidifier mode", turnOff: "default", turnOn: "default"},
  },
  {
    models: ["K10+", "K10+ Pro", "Mini Robot Vacuum K10+", "Mini Robot Vacuum K10+ Pro", "Robot Vacuum", "Robot Vacuum Cleaner S1", "Robot Vacuum Cleaner S1 Plus", "S1", "S1 Plus"],
    fields: ["battery", "onlineStatus", "workingStatus"],
    commands: {PowLevel: "0..3", dock: "default", start: "default", stop: "default"},
  },
  {
    models: ["K10+ Pro Combo", "K11+", "K11+ Pro", "K20+ Pro", "Robot Vacuum Cleaner K10+ Pro Combo", "Robot Vacuum Cleaner K11 Plus", "Robot Vacuum Cleaner K11 Plus Pro", "Robot Vacuum Cleaner K11+", "Robot Vacuum Cleaner K20 Plus Pro", "Robot Vacuum Cleaner K20+ Pro", "Robot Vacuum K11+", "Robot Vacuum K11+ Pro"],
    fields: ["battery", "onlineStatus", "taskType", "workingStatus"],
    commands: {dock: "default", pause: "default", setVolume: "0..100", startClean: "vacuum cycle"},
  },
  {
    models: ["Kata Friends"],
    fields: ["battery", "childLock", "hospitalized", "mode", "onlineStatus", "status", "version"],
    commands: {backHome: "default", mode: "Normal|Standby|Sleep"},
  },
  {
    models: ["Lock", "Lock Pro", "Lock Ultra", "Lock Ultra Max", "Smart Lock", "Smart Lock Pro", "Smart Lock Ultra", "Smart Lock Ultra Max"],
    fields: ["battery", "calibrate", "doorState", "lockState", "version"],
    commands: {},
  },
  {
    models: ["Lock Lite", "Smart Lock Lite"],
    fields: ["battery", "calibrate", "lockState", "version"],
    commands: {},
  },
  {
    models: ["Lock Pro Matter Enabled", "Lock Vision", "Lock Vision Pro", "Smart Lock Pro Wifi"],
    fields: ["battery", "calibrate", "doorState", "lockState", "onlineStatus", "version"],
    commands: {},
  },
  {
    models: ["Meter", "Meter Plus", "Meter Plus (JP)", "Meter Plus (US)", "Meter Pro", "MeterPlus", "MeterPro", "Outdoor Meter", "WoIOSensor"],
    fields: ["battery", "humidity", "temperature", "version"],
    commands: {},
  },
  {
    models: ["Meter Pro (CO2 Monitor)", "Meter Pro CO2", "MeterPro(CO2)"],
    fields: ["CO2", "battery", "humidity", "temperature", "version"],
    commands: {},
  },
  {
    models: ["Motion Sensor"],
    fields: ["battery", "brightness", "moveDetected", "version"],
    commands: {},
  },
  {
    models: ["Outdoor Plug (EU)", "Plug Mini (IT)"],
    fields: ["electricCurrent", "onlineStatus", "power", "switchStatus", "usedElectricity", "version", "voltage"],
    commands: {toggle: "default", turnOff: "default", turnOn: "default"},
  },
  {
    models: ["Permanent Outdoor Lights", "RGBICWW Floor Lamp", "RGBICWW Light Bars", "RGBICWW Strip Light"],
    fields: ["brightness", "color", "colorTemperature", "onlineStatus", "power", "version"],
    commands: {setBrightness: "0..100", setColor: "RGB", setColorTemperature: "2700..6500", toggle: "default", turnOff: "default", turnOn: "default"},
  },
  {
    models: ["Plug"],
    fields: ["power", "version"],
    commands: {turnOff: "default", turnOn: "default"},
  },
  {
    models: ["Plug Mini (EU)"],
    fields: ["electricCurrent", "power", "switchStatus", "usedElectricity", "version", "voltage"],
    commands: {toggle: "default", turnOff: "default", turnOn: "default"},
  },
  {
    models: ["Plug Mini (JP)", "Plug Mini (US)"],
    fields: ["electricCurrent", "electricityOfDay", "power", "version", "voltage", "weight"],
    commands: {toggle: "default", turnOff: "default", turnOn: "default"},
  },
  {
    models: ["RGBIC Neon Rope Light", "RGBIC Neon Wire Rope Light"],
    fields: ["brightness", "color", "onlineStatus", "power", "version"],
    commands: {setBrightness: "0..100", setColor: "RGB", toggle: "default", turnOff: "default", turnOn: "default"},
  },
  {
    models: ["RGBICWW Ceiling Light"],
    fields: ["colorLightBrightness", "colorLightPower", "colorLightRGB", "mainLightBrightness", "mainLightColorTemp", "mainLightPower", "onlineStatus", "power", "version"],
    commands: {setColorLightBrightness: "1..100", setColorLightRGB: "RGB", setMainLightBrightness: "1..100", setMainLightColorTemp: "2700..6500", toggle: "default", turnOff: "default", turnOffColorLight: "default", turnOffMainLight: "default", turnOn: "default", turnOnColorLight: "default", turnOnMainLight: "default"},
  },
  {
    models: ["Relay Switch 1"],
    fields: ["switchStatus", "version"],
    commands: {setMode: "0..3", toggle: "default", turnOff: "default", turnOn: "default"},
  },
  {
    models: ["Relay Switch 1PM"],
    fields: ["electricCurrent", "power", "switchStatus", "usedElectricity", "version", "voltage"],
    commands: {setMode: "0..3", toggle: "default", turnOff: "default", turnOn: "default"},
  },
  {
    models: ["Relay Switch 2PM"],
    fields: ["calibrate", "isStuck", "online", "position", "switch1ElectricCurrent", "switch1Power", "switch1Status", "switch1UsedElectricity", "switch1Voltage", "switch2ElectricCurrent", "switch2Power", "switch2Status", "switch2UsedElectricity", "switch2Voltage", "version"],
    commands: {setMode: "relay mode", setPosition: "0..100", toggle: "1|2", turnOff: "1|2", turnOn: "1|2"},
  },
  {
    models: ["Roller Shade"],
    fields: ["battery", "calibrate", "moving", "slidePosition", "version"],
    commands: {setPosition: "0..100"},
  },
  {
    models: ["Smart Radiator Thermostat"],
    fields: ["battery", "mode", "temperature", "version"],
    commands: {setManualModeTemperature: "4..35", setMode: "0..5", turnOff: "default", turnOn: "default"},
  },
  {
    models: ["Solar Pan/Tilt Cam 2K", "Video Doorbell", "Vision Doorbell"],
    fields: ["battery", "online", "version"],
    commands: {},
  },
  {
    models: ["Strip Light"],
    fields: ["brightness", "color", "onlineStatus", "power", "version"],
    commands: {setBrightness: "1..100", setColor: "RGB", toggle: "default", turnOff: "default", turnOn: "default"},
  },
  {
    models: ["Strip Light 3"],
    fields: ["brightness", "color", "colorTemperature", "power", "version"],
    commands: {setBrightness: "0..100", setColor: "RGB", setColorTemperature: "2700..6500", toggle: "default", turnOff: "default", turnOn: "default"},
  },
  {
    models: ["Water Detector", "Water Leak Detector"],
    fields: ["battery", "status", "version"],
    commands: {},
  },
  {
    models: ["Weather Station", "WeatherStation"],
    fields: ["battery", "humidity", "temperature", "version"],
    commands: {cancelCustom: "default"},
  },
];
