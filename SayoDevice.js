import LCD from "@SignalRGB/lcd";

export function Name() { return "SayoDevice"; }
export function VendorId() { return 0x8089; }
export function ProductId() { return 0x0009; }
export function Publisher() { return "slinkybuky"; }
export function DefaultPosition() { return [165, 60]; }
export function DefaultScale() { return 1.0; }
export function DeviceType() { return "Keyboard"; }

export function ControllableParameters() {
	return [
		{
			property: "enableLcd",
			group: "",
			label: "Enable LCD Control",
			type: "boolean",
			default: "true"
		}
	];
}

const INTERFACE = 1;
const USAGE = 0x0002;
const LED_USAGE_PAGE = 0xFF11;
const LCD_USAGE_PAGE = 0xFF12;

const LED_REPORT_LENGTH = 64;
const LED_REPORT_ID = 0x21;
const LED_ECHO = 0x03;
const LED_INFO_COMMAND = 0x00;
const LED_LIGHTING_COMMAND = 0x27;
const LED_REFRESH_MS = 500;

const LCD_REPORT_ID = 0x22;
const LCD_ECHO = 0x04;
const LCD_INFO_COMMAND = 0x02;
const LCD_FRAME_COMMAND = 0x25;

const DEFAULT_WIDTH = 160;
const DEFAULT_HEIGHT = 80;
const MAX_DIMENSION = 1024;

const REPORT_SIZE = 1024;
const HEADER_SIZE = 12;
const CHUNK_SIZE = REPORT_SIZE - HEADER_SIZE;

const RETRY_INTERVAL_MS = 1000;
const BLANK_RELEASE_MS = 1500;
const KEYS_SUBDEVICE = "Keys";

const DEVICES = {
	0x0004: {
		name: "SayoDevice O3C",
		image: "https://raw.githubusercontent.com/slinkybuky/sayo-signalrgb/main/icons/SayoDevice_O3C.png",
		layout: {
			size: [3, 1],
			names: ["Key 1", "Key 2", "Key 3"],
			positions: [[0, 0], [1, 0], [2, 0]],
			leds: [0, 1, 2]
		}
	},
	0x0006: {
		name: "SayoDevice O3C++",
		image: "https://raw.githubusercontent.com/slinkybuky/sayo-signalrgb/main/icons/SayoDevice_O3C_PP.png",
		layout: {
			size: [4, 1],
			names: ["Key 1", "Key 2", "Key 3", "Key 4"],
			positions: [[0, 0], [1, 0], [2, 0], [3, 0]],
			leds: [0, 1, 2, 3]
		}
	},
	unknown: {
		name: "Unknown SayoDevice",
		image: "https://raw.githubusercontent.com/slinkybuky/sayo-signalrgb/main/icons/Unknown_SayoDevice.png",
		layout: {
			size: [1, 1],
			names: ["LED 1"],
			positions: [[0, 0]],
			leds: [0]
		}
	}
};

let deviceConfig = null;
let previousPacket = null;
let ledErrorLogged = false;
let keysAsSubdevice = false;
let lastLedWrite = 0;

let deviceReady = false;
let lastInitAttempt = 0;
let streaming = false;
let blankSince = 0;

let lcdWidth = DEFAULT_WIDTH;
let lcdHeight = DEFAULT_HEIGHT;
let pixelCount = lcdWidth * lcdHeight;
let frameSize = pixelCount * 2;
let frameBuffer = new Array(frameSize).fill(0);

const packetBuffer = new Array(REPORT_SIZE).fill(0);

export function Validate(endpoint) {
	return endpoint.interface === INTERFACE &&
	endpoint.usage === USAGE &&
	(endpoint.usage_page === LED_USAGE_PAGE ||
	endpoint.usage_page === LCD_USAGE_PAGE);
}

function selectEndpoint(usagePage) {
	device.set_endpoint(INTERFACE, USAGE, usagePage);
}

export function Initialize() {
	deviceReady = false;
	streaming = false;

	device.setFrameRateTarget(60);
	setLcdSize(DEFAULT_WIDTH, DEFAULT_HEIGHT);
	initializeLeds();

	if (enableLcd) {
		tryHandshake();
	}
}

export function onEnableLcdChanged() {
	streaming = false;
	blankSince = 0;

	if (enableLcd) {
		tryHandshake();
	} else {
		deviceReady = false;
	}
}

export function Render() {
	renderLeds();
	renderLcd();
}

export function Shutdown() {
	deviceReady = false;
	streaming = false;

	try {
		if (deviceConfig) {
			const colors = Array.from(
				{ length: deviceConfig.layout.leds.length },
				() => [0, 0, 0]
			);

			selectEndpoint(LED_USAGE_PAGE);
			device.write(buildLightingPacket(colors), LED_REPORT_LENGTH);
		}
	} catch (error) {
		device.log("Failed to turn off LEDs: " + error);
	}

	previousPacket = null;
	deviceConfig = null;
}

function hex4(value) {
	return "0x" + value.toString(16).padStart(4, "0");
}

function buildLedPacket(command, index, data) {
	if (data.length > LED_REPORT_LENGTH - 8) {
		throw new Error("Packet payload exceeds report capacity");
	}

	const packet = new Array(LED_REPORT_LENGTH).fill(0);

	packet[0] = LED_REPORT_ID;
	packet[1] = LED_ECHO;

	const length = data.length + 4;

	packet[4] = length & 0xFF;
	packet[5] = (length >> 8) & 0xFF;
	packet[6] = command;
	packet[7] = index;

	for (let i = 0; i < data.length; i++) {
		packet[8 + i] = data[i] & 0xFF;
	}

	let checksum = 0;

	for (let i = 0; i < LED_REPORT_LENGTH; i += 2) {
		checksum += packet[i] | (packet[i + 1] << 8);
	}

	checksum &= 0xFFFF;

	packet[2] = checksum & 0xFF;
	packet[3] = (checksum >> 8) & 0xFF;

	return packet;
}

function parseModelInfo(response) {
	if (!response || response.length < 12) {
		return null;
	}

	let offset;

	if (response[0] === LED_REPORT_ID && response[1] === LED_ECHO) {
		offset = 4;
	} else if (response[0] === LED_ECHO) {
		offset = 3;
	} else {
		return null;
	}

	if (response.length < offset + 8) {
		return null;
	}

	const header = response[offset] | (response[offset + 1] << 8);
	const status = header >>> 10;
	const length = header & 0x03FF;
	const command = response[offset + 2];

	if (
		length < 12 ||
		length > LED_REPORT_LENGTH - offset ||
		command !== LED_INFO_COMMAND ||
		(status !== 0 && status !== 1)
	) {
		return null;
	}

	return {
		model: response[offset + 4] | (response[offset + 5] << 8),
		firmware: response[offset + 6] | (response[offset + 7] << 8)
	};
}

function readModelInfo() {
	try {
		selectEndpoint(LED_USAGE_PAGE);

		if (typeof device.clearReadBuffer === "function") {
			device.clearReadBuffer();
		}

		device.write(
			buildLedPacket(LED_INFO_COMMAND, 0x00, []),
					 LED_REPORT_LENGTH
		);

		for (let attempt = 0; attempt < 20; attempt++) {
			const response = device.read([LED_REPORT_ID], LED_REPORT_LENGTH, 250);

			if (!response || response.length === 0) {
				continue;
			}

			const info = parseModelInfo(
				Array.from(response, value => value & 0xFF)
			);

			if (info) {
				return info;
			}
		}
	} catch (error) {
		device.log("LED identification error: " + error);
	}

	return null;
}

function validateLayout(config) {
	if (!config || !config.layout) {
		return false;
	}

	const layout = config.layout;

	if (
		!Array.isArray(layout.size) ||
		layout.size.length !== 2 ||
		!Array.isArray(layout.names) ||
		!Array.isArray(layout.positions) ||
		!Array.isArray(layout.leds)
	) {
		return false;
	}

	const count = layout.names.length;

	if (
		count === 0 ||
		layout.positions.length !== count ||
		layout.leds.length !== count
	) {
		return false;
	}

	const [width, height] = layout.size;

	if (
		!Number.isInteger(width) ||
		!Number.isInteger(height) ||
		width < 1 ||
		height < 1
	) {
		return false;
	}

	const usedPositions = new Set();
	const usedLeds = new Set();

	for (let i = 0; i < count; i++) {
		const position = layout.positions[i];
		const led = layout.leds[i];

		if (
			!Array.isArray(position) ||
			position.length !== 2 ||
			!Number.isInteger(position[0]) ||
			!Number.isInteger(position[1]) ||
			position[0] < 0 ||
			position[0] >= width ||
			position[1] < 0 ||
			position[1] >= height ||
			!Number.isInteger(led) ||
			led < 0 ||
			led > 255
		) {
			return false;
		}

		const key = position.join(",");

		if (usedPositions.has(key) || usedLeds.has(led)) {
			return false;
		}

		usedPositions.add(key);
		usedLeds.add(led);
	}

	return true;
}

function createKeysSubdevice(layout) {
	if (
		typeof device.createSubdevice !== "function" ||
		typeof device.setSubdeviceLeds !== "function"
	) {
		return false;
	}

	try {
		device.createSubdevice(KEYS_SUBDEVICE);
		device.setSubdeviceName(KEYS_SUBDEVICE, "Keys");
		device.setSubdeviceSize(
			KEYS_SUBDEVICE,
			layout.size[0],
			layout.size[1]
		);
		device.setSubdeviceLeds(
			KEYS_SUBDEVICE,
			layout.names,
			layout.positions
		);

		return true;
	} catch (error) {
		device.log("Keys subdevice unavailable: " + error);

		if (typeof device.removeSubdevice === "function") {
			try {
				device.removeSubdevice(KEYS_SUBDEVICE);
			} catch (removeError) {}
		}

		return false;
	}
}

function applyDeviceConfig(config) {
	if (!validateLayout(config)) {
		device.log("Invalid device layout configuration");
		return false;
	}

	try {
		device.setName(config.name);
		device.setImageFromUrl(config.image);

		keysAsSubdevice = createKeysSubdevice(config.layout);

		if (!keysAsSubdevice) {
			device.setSize(config.layout.size);
			device.setControllableLeds(
				config.layout.names,
				config.layout.positions
			);
		}

		deviceConfig = config;
		previousPacket = null;

		return true;
	} catch (error) {
		deviceConfig = null;
		device.log("Failed to apply device configuration: " + error);
		return false;
	}
}

function initializeLeds() {
	deviceConfig = null;
	previousPacket = null;
	ledErrorLogged = false;
	keysAsSubdevice = false;
	lastLedWrite = 0;

	const info = readModelInfo();

	if (!info) {
		device.log("LED identification failed: no valid model-info response");
		return;
	}

	device.log(
		"SayoDevice model " + hex4(info.model) +
		", firmware " + hex4(info.firmware)
	);

	const config = DEVICES[info.model] || DEVICES.unknown;

	if (config === DEVICES.unknown) {
		device.log("Unrecognized SayoDevice model: " + hex4(info.model));
	}

	applyDeviceConfig(config);
}

function buildLightingPacket(colors) {
	const data = [];
	const leds = deviceConfig.layout.leds;
	const orderedColors = new Array(leds.length).fill(null);

	for (let i = 0; i < leds.length; i++) {
		orderedColors[leds[i]] = colors[i];
	}

	for (let i = 0; i < orderedColors.length; i++) {
		const color = orderedColors[i] || [0, 0, 0];

		data.push(
			color[0] & 0xFF,
			color[1] & 0xFF,
			color[2] & 0xFF,
			0xFF
		);
	}

	return buildLedPacket(LED_LIGHTING_COMMAND, 0x00, data);
}

function drainLedReplies() {
	for (let i = 0; i < 8; i++) {
		const response = device.read([LED_REPORT_ID], LED_REPORT_LENGTH, 0);

		if (!response || response.length === 0) {
			break;
		}
	}
}

function renderLeds() {
	if (!deviceConfig) {
		return;
	}

	try {
		const positions = deviceConfig.layout.positions;
		const colors = [];

		for (let i = 0; i < positions.length; i++) {
			const [x, y] = positions[i];

			const color = keysAsSubdevice
			? device.subdeviceColor(KEYS_SUBDEVICE, x, y)
			: device.color(x, y);

			colors.push(color || [0, 0, 0]);
		}

		const packet = buildLightingPacket(colors);
		const now = Date.now();

		if (
			previousPacket !== null &&
			now - lastLedWrite < LED_REFRESH_MS &&
			packet.every((value, index) => value === previousPacket[index])
		) {
			return;
		}

		selectEndpoint(LED_USAGE_PAGE);
		device.write(packet, LED_REPORT_LENGTH);
		drainLedReplies();

		previousPacket = packet;
		lastLedWrite = now;
	} catch (error) {
		if (!ledErrorLogged) {
			ledErrorLogged = true;
			device.log("LED update failed: " + error);
		}
	}
}

function renderLcd() {
	if (!enableLcd) {
		return;
	}

	if (!deviceReady) {
		if (Date.now() - lastInitAttempt >= RETRY_INTERVAL_MS) {
			tryHandshake();
		}
		return;
	}

	try {
		sendFrame();
	} catch (error) {
		deviceReady = false;
		lastInitAttempt = Date.now();
		device.log("LCD streaming failed: " + error);
	}
}

function setLcdSize(width, height) {
	lcdWidth = width;
	lcdHeight = height;
	pixelCount = width * height;
	frameSize = pixelCount * 2;
	frameBuffer = new Array(frameSize).fill(0);

	try {
		LCD.initialize({ width, height });
	} catch (error) {
		device.log("LCD.initialize failed: " + error);
	}
}

function tryHandshake() {
	lastInitAttempt = Date.now();
	blankSince = 0;

	try {
		const size = handshake();

		if (size.width !== lcdWidth || size.height !== lcdHeight) {
			setLcdSize(size.width, size.height);
		}

		deviceReady = true;
		streaming = false;
	} catch (error) {
		deviceReady = false;
		device.log("Sayo handshake failed: " + error);
	}
}

function drainReplies() {
	if (typeof device.clearReadBuffer === "function") {
		device.clearReadBuffer();
	}

	let emptyReads = 0;

	for (let i = 0; i < 512 && emptyReads < 2; i++) {
		const response = device.read([LCD_REPORT_ID], REPORT_SIZE, 2);

		if (!response || response.length === 0) {
			emptyReads++;
		} else {
			emptyReads = 0;
		}
	}
}

function handshake() {
	selectEndpoint(LCD_USAGE_PAGE);
	drainReplies();

	const request = new Array(REPORT_SIZE).fill(0);

	request[0] = LCD_REPORT_ID;
	request[1] = LCD_ECHO;
	request[2] = 0x28;
	request[3] = 0x04;
	request[4] = 0x04;
	request[5] = 0x00;
	request[6] = LCD_INFO_COMMAND;

	device.write(request, REPORT_SIZE);

	const deadline = Date.now() + 2500;

	while (Date.now() < deadline) {
		const response = device.read([LCD_REPORT_ID], REPORT_SIZE, 100);

		if (
			!response ||
			response.length < 12 ||
			response[0] !== LCD_REPORT_ID ||
			response[1] !== LCD_ECHO ||
			response[6] !== LCD_INFO_COMMAND
		) {
			continue;
		}

		const width = response[8] | (response[9] << 8);
		const height = response[10] | (response[11] << 8);

		if (
			width < 1 ||
			height < 1 ||
			width > MAX_DIMENSION ||
			height > MAX_DIMENSION
		) {
			throw new Error("Implausible LCD resolution " + width + "x" + height);
		}

		return { width, height };
	}

	throw new Error("no sysinfo reply (timed out)");
}

function convertFrame(rgba) {
	let index = 0;

	for (let i = 0; i < pixelCount * 4; i += 4) {
		const pixel =
		((rgba[i] >> 3) << 11) |
		((rgba[i + 1] >> 2) << 5) |
		(rgba[i + 2] >> 3);

		frameBuffer[index++] = pixel & 0xFF;
		frameBuffer[index++] = (pixel >> 8) & 0xFF;
	}

	return frameBuffer;
}

function makePacket(frame, offset, length) {
	const packet = packetBuffer;

	packet[0] = LCD_REPORT_ID;
	packet[1] = LCD_ECHO;
	packet[2] = 0;
	packet[3] = 0;

	const protocolLength = length + 8;

	packet[4] = protocolLength & 0xFF;
	packet[5] = (protocolLength >> 8) & 0xFF;
	packet[6] = LCD_FRAME_COMMAND;
	packet[7] = 0;

	packet[8] = offset & 0xFF;
	packet[9] = (offset >> 8) & 0xFF;
	packet[10] = (offset >> 16) & 0xFF;
	packet[11] = (offset >> 24) & 0xFF;

	for (let i = 0; i < length; i++) {
		packet[HEADER_SIZE + i] = frame[offset + i];
	}

	for (let i = HEADER_SIZE + length; i < REPORT_SIZE; i++) {
		packet[i] = 0;
	}

	const packetLength = HEADER_SIZE + length;
	const checksumLength = packetLength + (packetLength & 1);
	let checksum = 0;

	for (let i = 0; i < checksumLength; i += 2) {
		checksum += packet[i] | (packet[i + 1] << 8);
	}

	packet[2] = checksum & 0xFF;
	packet[3] = (checksum >> 8) & 0xFF;

	return packet;
}

function isBlank(rgba) {
	for (let i = 0; i < pixelCount * 4; i += 4) {
		if (rgba[i] || rgba[i + 1] || rgba[i + 2]) {
			return false;
		}
	}

	return true;
}

function drainRepliesFast() {
	for (let i = 0; i < 64; i++) {
		const response = device.read([LCD_REPORT_ID], REPORT_SIZE, 0);

		if (!response || response.length === 0) {
			break;
		}
	}
}

function pushFrame(frame) {
	selectEndpoint(LCD_USAGE_PAGE);

	for (let offset = 0; offset < frameSize; offset += CHUNK_SIZE) {
		const length = Math.min(CHUNK_SIZE, frameSize - offset);
		device.write(makePacket(frame, offset, length), REPORT_SIZE);
	}

	drainRepliesFast();
}

function sendFrame() {
	let rgba;

	try {
		rgba = LCD.getFrame({ format: "RGBA" });
	} catch (error) {
		rgba = null;
	}

	const hasFrame = rgba && rgba.length >= pixelCount * 4;
	const blank = !hasFrame || isBlank(rgba);

	if (blank) {
		if (!streaming) {
			return;
		}

		const now = Date.now();

		if (blankSince === 0) {
			blankSince = now;
		}

		frameBuffer.fill(0);
		pushFrame(frameBuffer);

		if (now - blankSince >= BLANK_RELEASE_MS) {
			streaming = false;
			blankSince = 0;
		}

		return;
	}

	blankSince = 0;

	if (!streaming) {
		streaming = true;
		handshake();
	}

	pushFrame(convertFrame(rgba));
}
