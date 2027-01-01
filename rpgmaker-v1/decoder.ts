/**
 * Native Browser Stardew Valley XNB (LZX 0x80 + LZ4 0x40 + Uncompressed) & tBIN10 Map + Texture2D Parser.
 * Uses `xnb` for full LZX/LZ4/DXT/RGBA32 XNB container decoding, paired with our fast tBIN10 map/warp/collision parser.
 */

import { bufferToXnb } from './xnb.js';
import type { Hotspot, MapLayer, SkinPack, UniversalMap, Warp, WorldPack } from '../schemas/types';

export type TbinPropertyValue = boolean | number | string;
export type TbinProperties = Record<string, TbinPropertyValue>;

export interface TbinTileSheet {
  id: string;
  description: string;
  imageSource: string;
  normalizedSheetKey: string;
  sheetWidth: number; // in tiles
  sheetHeight: number; // in tiles
  tileWidth: number;
  tileHeight: number;
  marginWidth: number;
  marginHeight: number;
  spacingWidth: number;
  spacingHeight: number;
  properties: TbinProperties;
  /** Indexed per tileIndex: e.g. tileProps[123]['Water'] = 'T' */
  tileIndexProps: Record<number, TbinProperties>;
}

export interface TbinTileFrame {
  blendMode: number;
  props: TbinProperties;
  sheetId: string;
  tileIndex: number;
}

export interface TbinStaticTile {
  blendMode: number;
  kind: 'static';
  sheetId: string;
  tileIndex: number;
  props: TbinProperties;
}

export interface TbinAnimatedTile {
  kind: 'animated';
  frameInterval: number;
  frames: TbinTileFrame[];
  props: TbinProperties;
}

export type TbinTile = TbinStaticTile | TbinAnimatedTile;

export interface TbinLayer {
  id: string;
  visible: boolean;
  description: string;
  width: number;
  height: number;
  tileWidth: number;
  tileHeight: number;
  properties: TbinProperties;
  /** Flat row-major array of length width * height (null = empty cell) */
  tiles: Array<TbinTile | null>;
}

export interface ParsedWarp {
  x: number;
  y: number;
  rawX: number;
  rawY: number;
  targetMap: string;
  targetX: number;
  targetY: number;
  trigger: 'step' | 'door';
  label?: string;
}

export interface ParsedActionSpot {
  x: number;
  y: number;
  rawAction: string;
  kind: 'shop' | 'mailbox' | 'shipping_bin' | 'sleep' | 'warp' | 'garbage';
  warp?: ParsedWarp;
  garbageId?: string;
}

export interface ParsedStardewMap {
  sourceId: string;
  trailingBytes: number;
  description: string;
  key: string; // canonical lowercase map key, e.g. 'town', 'farm', 'seedshop'
  originalName: string; // e.g. 'Town', 'Farm', 'SeedShop'
  id: string;
  width: number;
  height: number;
  tileWidth: number;
  tileHeight: number;
  isIndoor: boolean;
  properties: TbinProperties;
  tileSheets: TbinTileSheet[];
  tileSheetById: Record<string, TbinTileSheet>;
  layers: TbinLayer[];
  layerById: Record<string, TbinLayer>;
  warps: ParsedWarp[];
  actionSpots: ParsedActionSpot[];
  /** Flat row-major solid flag array (1 = blocked, 0 = walkable) */
  solidGrid: Uint8Array;
}

export type XnbDecodeResult =
  | { kind: 'map'; map: ParsedStardewMap; rawTbinBytes: Uint8Array }
  | { kind: 'texture'; width: number; height: number; rgba: Uint8ClampedArray }
  | { kind: 'unsupported'; reason: string };

const textDecoder = new TextDecoder('utf-8');
const textEncoder = new TextEncoder();

export function normalizeTilesheetKey(rawSource: string): string {
  const cleaned =
    rawSource
      .replace(/\\/g, '/')
      .split('/')
      .pop() ?? rawSource;
  return cleaned
    .replace(/\.(png|xnb|tbin)$/i, '')
    .replace(/\.+$/, '')
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, '');
}

export function normalizeMapKey(rawName: string): string {
  const cleaned =
    rawName
      .replace(/\\/g, '/')
      .split('/')
      .pop() ?? rawName;
  return cleaned
    .replace(/\.(xnb|tbin|tmx|json)$/i, '')
    .replace(/\.+$/, '')
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, '');
}

/**
 * Infers the canonical SkinPack asset key (`tileset:*`, `char:*`, `portrait:*`, `item:*`)
 * from a file name or relative folder path (e.g. `Content/Portraits/Abigail.xnb` -> `portrait:abigail`).
 */
export function inferTextureAssetKey(filePath: string): string {
  const normalizedPath = filePath.replace(/\\/g, '/').toLowerCase();
  const baseKey = normalizeTilesheetKey(filePath) || 'texture';
  if (/(^|\/)portraits?\//.test(normalizedPath)) {
    return `portrait:${baseKey}`;
  }
  if (/(^|\/)characters?\//.test(normalizedPath) || /(^|\/)sprites?\//.test(normalizedPath)) {
    return `char:${baseKey}`;
  }
  if (/(^|\/)items?\//.test(normalizedPath) || /(^|\/)objects?\//.test(normalizedPath)) {
    return `item:${baseKey}`;
  }
  return `tileset:${baseKey}`;
}

class BinReader {
  private view: DataView;
  public bytes: Uint8Array;
  public pos = 0;

  constructor(bytes: Uint8Array) {
    this.bytes = bytes;
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  readByte(): number {
    if (this.pos >= this.bytes.length) throw new Error(`tBIN10 截断，偏移 ${this.pos}，读取 byte`);
    return this.bytes[this.pos++];
  }

  readInt32(): number {
    if (this.pos + 4 > this.bytes.length) throw new Error(`tBIN10 截断，偏移 ${this.pos}，读取 int32`);
    const v = this.view.getInt32(this.pos, true);
    this.pos += 4;
    return v;
  }

  readFloat32(): number {
    if (this.pos + 4 > this.bytes.length) throw new Error(`tBIN10 截断，偏移 ${this.pos}，读取 float32`);
    const v = this.view.getFloat32(this.pos, true);
    this.pos += 4;
    return v;
  }

  readBytes(len: number): Uint8Array {
    if (len < 0 || this.pos + len > this.bytes.length) {
      throw new Error(`tBIN10 长度无效或截断，偏移 ${this.pos}，读取 ${len} 字节`);
    }
    const slice = this.bytes.subarray(this.pos, this.pos + len);
    this.pos += len;
    return slice;
  }

  readTbinString(): string {
    const len = this.readInt32();
    if (len === 0) return '';
    return textDecoder.decode(this.readBytes(len));
  }
}

function readTbinProperties(r: BinReader): TbinProperties {
  const count = r.readInt32();
  if (count < 0) throw new Error(`属性数量无效，偏移 ${r.pos - 4}`);
  const props: TbinProperties = Object.create(null);
  for (let i = 0; i < count; i++) {
    const key = r.readTbinString();
    const type = r.readByte();
    if (type === 0) {
      props[key] = r.readByte() !== 0;
    } else if (type === 1) {
      props[key] = r.readInt32();
    } else if (type === 2) {
      const value = r.readFloat32();
      if (!Number.isFinite(value)) throw new Error(`属性 "${key}" 浮点值无效，偏移 ${r.pos - 4}`);
      props[key] = value;
    } else if (type === 3) {
      props[key] = r.readTbinString();
    } else {
      throw new Error(`Unknown tBIN10 property type ${type} for key "${key}"`);
    }
  }
  return props;
}

/**
 * Parses a raw `tBIN10` byte buffer (either extracted from XNB `TideReader` or standalone `.tbin` file).
 */
export function parseTbinBuffer(rawBytes: Uint8Array, fileNameHint: string): ParsedStardewMap {
  const r = new BinReader(rawBytes);
  const magic = textDecoder.decode(r.readBytes(6));
  if (magic !== 'tBIN10') {
    throw new Error(`Invalid tBIN magic "${magic}" (expected tBIN10)`);
  }

  const mapId = r.readTbinString();
  const description = r.readTbinString();
  const mapProps = readTbinProperties(r);

  // TileSheets
  const sheetCount = r.readInt32();
  if (sheetCount < 0) throw new Error(`图集数量无效，偏移 ${r.pos - 4}`);
  const tileSheets: TbinTileSheet[] = [];
  const tileSheetById: Record<string, TbinTileSheet> = Object.create(null);

  for (let i = 0; i < sheetCount; i++) {
    const id = r.readTbinString();
    const description = r.readTbinString();
    const imageSource = r.readTbinString();
    const sheetWidth = r.readInt32();
    const sheetHeight = r.readInt32();
    const tileWidth = r.readInt32();
    const tileHeight = r.readInt32();
    const marginWidth = r.readInt32();
    const marginHeight = r.readInt32();
    const spacingWidth = r.readInt32();
    const spacingHeight = r.readInt32();
    const properties = readTbinProperties(r);

    const tileIndexProps: Record<number, TbinProperties> = {};
    for (const [k, v] of Object.entries(properties)) {
      if (k.startsWith('@TileIndex@')) {
        const rest = k.slice('@TileIndex@'.length);
        const atIdx = rest.indexOf('@');
        if (atIdx > 0) {
          const idxNum = Number(rest.slice(0, atIdx));
          const propName = rest.slice(atIdx + 1);
          if (Number.isFinite(idxNum)) {
            if (!tileIndexProps[idxNum]) tileIndexProps[idxNum] = Object.create(null);
            tileIndexProps[idxNum][propName] = v;
          }
        }
      }
    }

    const sheet: TbinTileSheet = {
      id,
      description,
      imageSource,
      normalizedSheetKey: normalizeTilesheetKey(imageSource),
      sheetWidth,
      sheetHeight,
      tileWidth,
      tileHeight,
      marginWidth,
      marginHeight,
      spacingWidth,
      spacingHeight,
      properties,
      tileIndexProps,
    };
    tileSheets.push(sheet);
    tileSheetById[id] = sheet;
  }

  // Layers
  const layerCount = r.readInt32();
  if (layerCount < 1) throw new Error(`图层数量无效，偏移 ${r.pos - 4}`);
  const layers: TbinLayer[] = [];
  const layerById: Record<string, TbinLayer> = Object.create(null);
  let mapWidth = 0;
  let mapHeight = 0;
  let mapTileW = 16;
  let mapTileH = 16;
  let totalCells = 0;

  for (let i = 0; i < layerCount; i++) {
    const id = r.readTbinString();
    const visible = r.readByte() !== 0;
    const description = r.readTbinString();
    const width = r.readInt32();
    const height = r.readInt32();
    const tileWidth = r.readInt32();
    const tileHeight = r.readInt32();
    const properties = readTbinProperties(r);

    // Check the declared dimensions before allocating the layer array.
    totalCells += width * height;
    if (width < 1 || height < 1 || width > 4096 || height > 4096 ||
        totalCells > 4_000_000 || Math.max(mapWidth, width) * Math.max(mapHeight, height) > 1_000_000) {
      throw new Error('tBIN10 地图尺寸或图层总格数超出支持范围');
    }
    if (width > mapWidth) mapWidth = width;
    if (height > mapHeight) mapHeight = height;
    if (tileWidth > 0) mapTileW = tileWidth;
    if (tileHeight > 0) mapTileH = tileHeight;

    const tiles: Array<TbinTile | null> = new Array(width * height).fill(null);
    let activeSheetId = tileSheets[0]?.id ?? '';

    for (let y = 0; y < height; y++) {
      let x = 0;
      while (x < width) {
        const tag = r.readByte();
        if (tag === 0x4e) {
          const skip = r.readInt32();
          if (skip < 1 || skip > width - x) {
            throw new Error(`图层 "${id}" (${x},${y}) 空格越界，偏移 ${r.pos - 4}`);
          }
          x += skip;
        } else if (tag === 0x54) {
          activeSheetId = r.readTbinString();
        } else if (tag === 0x53) {
          const tileIndex = r.readInt32();
          const blendMode = r.readByte();
          const tileProps = readTbinProperties(r);
          if (x < width) {
            tiles[y * width + x] = {
              kind: 'static',
              sheetId: activeSheetId,
              blendMode,
              tileIndex,
              props: tileProps,
            };
          }
          x++;
        } else if (tag === 0x41) {
          const frameInterval = r.readInt32();
          const frameCount = r.readInt32();
          if (frameCount < 1 || frameInterval < 0) {
            throw new Error(`图层 "${id}" (${x},${y}) 动画参数无效，偏移 ${r.pos - 8}`);
          }
          const frames: TbinTileFrame[] = [];
          let animSheetId = activeSheetId;
          let readFrames = 0;
          while (readFrames < frameCount) {
            const ftag = r.readByte();
            if (ftag === 0x54) {
              animSheetId = r.readTbinString();
            } else if (ftag === 0x53) {
              const tileIndex = r.readInt32();
              const blendMode = r.readByte();
              const props = readTbinProperties(r);
              frames.push({ sheetId: animSheetId, tileIndex, blendMode, props });
              readFrames++;
            } else {
              throw new Error(`Unexpected AnimatedTile frame tag 0x${ftag.toString(16)}`);
            }
          }
          const animProps = readTbinProperties(r);
          if (x < width && frames.length > 0) {
            tiles[y * width + x] = {
              kind: 'animated',
              frameInterval,
              frames,
              props: animProps,
            };
          }
          x++;
        } else {
          throw new Error(
            `Unknown tBIN10 tile tag 0x${tag.toString(16)} in layer "${id}" at (${x},${y})`,
          );
        }
      }
    }

    const layer: TbinLayer = {
      id,
      visible,
      description,
      width,
      height,
      tileWidth,
      tileHeight,
      properties,
      tiles,
    };
    layers.push(layer);
    layerById[id] = layer;
  }

  const getPropCI = (
    props: TbinProperties | undefined,
    nameLower: string,
  ): TbinPropertyValue | undefined => {
    if (!props) return undefined;
    for (const [k, v] of Object.entries(props)) {
      if (k.toLowerCase() === nameLower) return v;
    }
    return undefined;
  };

  const warps: ParsedWarp[] = [];
  const rawWarp = getPropCI(mapProps, 'warp');
  if (typeof rawWarp === 'string' && rawWarp.trim()) {
    const tokens = rawWarp.trim().split(/\s+/);
    for (let i = 0; i + 4 < tokens.length; i += 5) {
      const wx = Number(tokens[i]);
      const wy = Number(tokens[i + 1]);
      const targetMap = tokens[i + 2];
      const tx = Number(tokens[i + 3]);
      const ty = Number(tokens[i + 4]);
      if (
        Number.isFinite(wx) &&
        Number.isFinite(wy) &&
        targetMap &&
        Number.isFinite(tx) &&
        Number.isFinite(ty)
      ) {
        const clampedX = Math.max(0, Math.min(mapWidth - 1, Math.round(wx)));
        const clampedY = Math.max(0, Math.min(mapHeight - 1, Math.round(wy)));
        warps.push({
          x: clampedX,
          y: clampedY,
          rawX: wx,
          rawY: wy,
          targetMap,
          targetX: tx,
          targetY: ty,
          trigger: 'step',
        });
      }
    }
  }

  const solidGrid = new Uint8Array(mapWidth * mapHeight);
  const actionSpots: ParsedActionSpot[] = [];

  const backLayer = layerById.Back ?? layers.find((l) => l.id.toLowerCase() === 'back');
  const buildingsLayer =
    layerById.Buildings ?? layers.find((l) => l.id.toLowerCase() === 'buildings');

  const getMergedTileProp = (
    tile: TbinTile | null,
    propNameLower: string,
  ): TbinPropertyValue | undefined => {
    if (!tile) return undefined;
    const direct = getPropCI(tile.props, propNameLower);
    if (direct !== undefined) return direct;
    const sheetId = tile.kind === 'static' ? tile.sheetId : tile.frames[0]?.sheetId;
    const tileIndex = tile.kind === 'static' ? tile.tileIndex : tile.frames[0]?.tileIndex;
    if (!sheetId || tileIndex === undefined) return undefined;
    const sheet = tileSheetById[sheetId];
    return getPropCI(sheet?.tileIndexProps[tileIndex], propNameLower);
  };

  const warpLookup = new Set(warps.map((w) => `${w.x},${w.y}`));

  for (let y = 0; y < mapHeight; y++) {
    for (let x = 0; x < mapWidth; x++) {
      const idx = y * mapWidth + x;
      const backTile =
        backLayer && x < backLayer.width && y < backLayer.height
          ? backLayer.tiles[y * backLayer.width + x]
          : null;
      const bldgTile =
        buildingsLayer && x < buildingsLayer.width && y < buildingsLayer.height
          ? buildingsLayer.tiles[y * buildingsLayer.width + x]
          : null;

      const rawAction = getMergedTileProp(bldgTile, 'action');
      let isDoorWarpTile = false;
      if (typeof rawAction === 'string' && rawAction.trim()) {
        const parts = rawAction.trim().split(/\s+/);
        const cmd = parts[0];
        if ((cmd === 'Warp' || cmd === 'LockedDoorWarp') && parts.length >= 4) {
          const tx = Number(parts[1]);
          const ty = Number(parts[2]);
          const targetMap = parts[3];
          if (Number.isFinite(tx) && Number.isFinite(ty) && targetMap) {
            const doorWarp: ParsedWarp = {
              x,
              y,
              rawX: x,
              rawY: y,
              targetMap,
              targetX: tx,
              targetY: ty,
              trigger: 'door',
            };
            warps.push(doorWarp);
            actionSpots.push({ x, y, rawAction, kind: 'warp', warp: doorWarp });
            isDoorWarpTile = true;
          }
        } else if (cmd === 'WarpCommunityCenter') {
          const doorWarp: ParsedWarp = {
            x,
            y,
            rawX: x,
            rawY: y,
            targetMap: 'CommunityCenter',
            targetX: 32,
            targetY: 22,
            trigger: 'door',
          };
          warps.push(doorWarp);
          actionSpots.push({ x, y, rawAction, kind: 'warp', warp: doorWarp });
          isDoorWarpTile = true;
        } else if (cmd === 'Warp_Sunroom_Door') {
          const doorWarp: ParsedWarp = {
            x,
            y,
            rawX: x,
            rawY: y,
            targetMap: 'Sunroom',
            targetX: 5,
            targetY: 13,
            trigger: 'door',
          };
          warps.push(doorWarp);
          actionSpots.push({ x, y, rawAction, kind: 'warp', warp: doorWarp });
          isDoorWarpTile = true;
        } else if (cmd === 'EnterSewer') {
          const doorWarp: ParsedWarp = {
            x,
            y,
            rawX: x,
            rawY: y,
            targetMap: 'Sewer',
            targetX: 16,
            targetY: 11,
            trigger: 'door',
          };
          warps.push(doorWarp);
          actionSpots.push({ x, y, rawAction, kind: 'warp', warp: doorWarp });
          isDoorWarpTile = true;
        } else if (cmd === 'WarpMensLocker') {
          const doorWarp: ParsedWarp = {
            x,
            y,
            rawX: x,
            rawY: y,
            targetMap: 'BathHouse_MensLocker',
            targetX: 4,
            targetY: 4,
            trigger: 'door',
          };
          warps.push(doorWarp);
          actionSpots.push({ x, y, rawAction, kind: 'warp', warp: doorWarp });
          isDoorWarpTile = true;
        } else if (cmd === 'WarpWomensLocker') {
          const doorWarp: ParsedWarp = {
            x,
            y,
            rawX: x,
            rawY: y,
            targetMap: 'BathHouse_WomensLocker',
            targetX: 4,
            targetY: 4,
            trigger: 'door',
          };
          warps.push(doorWarp);
          actionSpots.push({ x, y, rawAction, kind: 'warp', warp: doorWarp });
          isDoorWarpTile = true;
        } else if (cmd === 'Buy' || cmd === 'OpenShop' || cmd === 'Shop' || cmd === 'SeedShop') {
          actionSpots.push({ x, y, rawAction, kind: 'shop' });
        } else if (cmd === 'Mailbox') {
          actionSpots.push({ x, y, rawAction, kind: 'mailbox' });
        } else if (cmd.toLowerCase() === 'garbage') {
          actionSpots.push({
            x,
            y,
            rawAction,
            kind: 'garbage',
            garbageId: parts[1] ?? `${x}_${y}`,
          });
        }
      }

      const rawTouch = getMergedTileProp(backTile, 'touchaction');
      if (typeof rawTouch === 'string' && rawTouch.trim()) {
        const parts = rawTouch.trim().split(/\s+/);
        if (parts[0] === 'MagicWarp' && parts.length >= 4) {
          const targetMap = parts[1];
          const tx = Number(parts[2]);
          const ty = Number(parts[3]);
          if (Number.isFinite(tx) && Number.isFinite(ty)) {
            warps.push({
              x,
              y,
              rawX: x,
              rawY: y,
              targetMap,
              targetX: tx,
              targetY: ty,
              trigger: 'step',
            });
            warpLookup.add(`${x},${y}`);
          }
        }
      }

      if (warpLookup.has(`${x},${y}`)) {
        solidGrid[idx] = 0;
        continue;
      }

      if (!backTile) {
        solidGrid[idx] = 1;
        continue;
      }

      const bldgPassable = getMergedTileProp(bldgTile, 'passable');
      const isBldgPassable =
        bldgPassable === true ||
        bldgPassable === 'T' ||
        bldgPassable === 't' ||
        bldgPassable === 'true';

      if (bldgTile) {
        const isOpenDoor =
          typeof rawAction === 'string' && rawAction.trim().toLowerCase().startsWith('door');
        if (isBldgPassable || isOpenDoor) {
          solidGrid[idx] = 0;
        } else if (isDoorWarpTile) {
          solidGrid[idx] = 1;
        } else {
          solidGrid[idx] = 1;
        }
        continue;
      }

      const backWater = getMergedTileProp(backTile, 'water');
      const backPassable = getMergedTileProp(backTile, 'passable');
      if (
        backWater === true ||
        backWater === 'T' ||
        backWater === 't' ||
        backPassable === false ||
        backPassable === 'F' ||
        backPassable === 'f'
      ) {
        solidGrid[idx] = 1;
        continue;
      }

      solidGrid[idx] = 0;
    }
  }

  const originalName = fileNameHint
    .replace(/\\/g, '/')
    .split('/')
    .pop()!
    .replace(/\.(xnb|tbin)$/i, '')
    .replace(/\.+$/, '');

  const outdoorsProp = getPropCI(mapProps, 'outdoors');
  const isIndoor = !(
    outdoorsProp === true ||
    outdoorsProp === 'T' ||
    outdoorsProp === 't' ||
    outdoorsProp === 'true'
  );

  return {
    key: normalizeMapKey(originalName),
    originalName,
    id: mapId || originalName,
    sourceId: mapId,
    trailingBytes: rawBytes.length - r.pos,
    description,
    width: mapWidth,
    height: mapHeight,
    tileWidth: mapTileW,
    tileHeight: mapTileH,
    isIndoor,
    properties: mapProps,
    tileSheets,
    tileSheetById,
    layers,
    layerById,
    warps,
    actionSpots,
    solidGrid,
  };
}

/**
 * Decodes an `.xnb` (LZX 0x80 / LZ4 0x40 / Uncompressed) or raw `.tbin` ArrayBuffer.
 */
export function decodeStardewXnb(buffer: ArrayBuffer, fileNameHint: string): XnbDecodeResult {
  const bytes = new Uint8Array(buffer);
  if (bytes.length < 10) {
    return { kind: 'unsupported', reason: '文件过小，不是有效的 XNB/tBIN 文件' };
  }

  if (
    bytes[0] === 0x74 &&
    bytes[1] === 0x42 &&
    bytes[2] === 0x49 &&
    bytes[3] === 0x4e
  ) {
    const map = parseTbinBuffer(bytes, fileNameHint);
    return { kind: 'map', map, rawTbinBytes: bytes };
  }

  const magic = String.fromCharCode(bytes[0], bytes[1], bytes[2]);
  if (magic !== 'XNB') {
    return { kind: 'unsupported', reason: `无效文件头 "${magic}"` };
  }

  try {
    const xnbData = bufferToXnb(buffer);
    const exp = xnbData.content?.export;

    if (exp && exp.type === 'TBin') {
      const rawTbinBytes =
        exp.data instanceof Uint8Array
          ? exp.data
          : new Uint8Array(exp.data as ArrayBuffer);
      const map = parseTbinBuffer(rawTbinBytes, fileNameHint);
      return { kind: 'map', map, rawTbinBytes };
    }

    if (exp && exp.type === 'Texture2D') {
      const tex = exp as {
        type: 'Texture2D';
        data: Uint8Array | ArrayBuffer;
        width: number;
        height: number;
      };
      const u8 = tex.data instanceof Uint8Array ? tex.data : new Uint8Array(tex.data);
      const rgba = new Uint8ClampedArray(u8.buffer, u8.byteOffset, u8.byteLength);
      return { kind: 'texture', width: tex.width, height: tex.height, rgba };
    }

    const readerType = xnbData.readers?.[0]?.type ?? xnbData.contentType ?? 'unknown';
    return { kind: 'unsupported', reason: `非地图/纹理类型 (${readerType})` };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { kind: 'unsupported', reason: `XNB 解码失败: ${msg}` };
  }
}

/**
 * Converts decoded RGBA32 pixels into a PNG Blob.
 */
export function rgbaToPngBlob(
  width: number,
  height: number,
  rgba: Uint8ClampedArray,
): Promise<Blob> {
  return new Promise((resolve, reject) => {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      reject(new Error('Could not create 2D canvas context'));
      return;
    }
    const imgData = ctx.createImageData(width, height);
    imgData.data.set(rgba);
    ctx.putImageData(imgData, 0, 0);
    canvas.toBlob((blob) => {
      if (blob) resolve(blob);
      else reject(new Error('Failed to encode Texture2D as PNG blob'));
    }, 'image/png');
  });
}
