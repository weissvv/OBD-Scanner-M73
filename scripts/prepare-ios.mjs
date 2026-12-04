#!/usr/bin/env node
/**
 * Подготовка веб-ассетов (www/) и пост-обработка сгенерированного iOS-проекта Capacitor 7.
 * Режимы:
 *   node scripts/prepare-ios.mjs [--out-dir <dir>]
 *   node scripts/prepare-ios.mjs --post-sync [--ios-dir <dir>] [--version <ver>] [--build <num>]
 */

import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

// Список файлов, которые реально нужны в runtime веб-интерфейса (sw.js намеренно исключён)
const WEB_RUNTIME_FILES = [
  'index.html',
  'styles.css',
  'elm327.js',
  'native-ble.js',
  'm73.js',
  'logger.js',
  'dashboard-widgets.js',
  'app.js',
  'xlsx.full.min.js',
  'manifest.json',
  'icon-192.png',
  'icon-512.png',
  'apple-touch-icon.png'
];

const BT_USAGE_DESCRIPTION =
  'Приложению требуется доступ к Bluetooth для связи с диагностическим адаптером ELM327 BLE в реальном времени и записи логов в фоне.';

function parseArgs(argv) {
  const args = {
    postSync: false,
    outDir: path.join(ROOT_DIR, 'www'),
    iosDir: path.join(ROOT_DIR, 'ios'),
    version: '',
    build: ''
  };

  for (let i = 2; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--post-sync') {
      args.postSync = true;
    } else if (token === '--out-dir' && i + 1 < argv.length) {
      args.outDir = path.resolve(argv[++i]);
    } else if (token === '--ios-dir' && i + 1 < argv.length) {
      args.iosDir = path.resolve(argv[++i]);
    } else if (token === '--version' && i + 1 < argv.length) {
      args.version = String(argv[++i]).replace(/^v/i, '').trim();
    } else if (token === '--build' && i + 1 < argv.length) {
      args.build = String(argv[++i]).trim();
    } else {
      throw new Error(`Неизвестный аргумент: ${token}`);
    }
  }
  return args;
}

function escapeXml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function formatPlistValue(valueXml, indent) {
  const lines = String(valueXml).split('\n');
  if (lines.length === 1) return `${indent}${lines[0]}`;
  return lines.map((line) => `${indent}${line}`).join('\n');
}

/**
 * Находит конечную позицию XML-значения в plist начиная с pos (учитывает вложенные <dict>/<array> и самозакрывающиеся теги).
 */
function findPlistValueEnd(xmlText, pos) {
  let i = pos;
  while (i < xmlText.length && /\s/.test(xmlText[i])) i += 1;
  const selfClosing = xmlText.slice(i).match(/^<(true|false|string|array|dict|data|date|integer|real)\s*\/>/);
  if (selfClosing) {
    return i + selfClosing[0].length;
  }
  const openTag = xmlText.slice(i).match(/^<(dict|array|string|integer|real|date|data)>/);
  if (!openTag) return -1;
  const tagName = openTag[1];
  let depth = 1;
  let cursor = i + openTag[0].length;
  const tagRe = new RegExp(`<(/?)${tagName}(?:\\s*\\/)?>`, 'g');
  tagRe.lastIndex = cursor;
  let m;
  while ((m = tagRe.exec(xmlText)) !== null) {
    const full = m[0];
    if (full.endsWith('/>')) continue;
    if (m[1] === '/') {
      depth -= 1;
      if (depth === 0) {
        return tagRe.lastIndex;
      }
    } else {
      depth += 1;
    }
  }
  return -1;
}

/**
 * Безопасный upsert ключа строго на корневом уровне <dict> внутри <plist> (без уязвимости к $&-шаблонам и вложенным <dict>).
 */
function upsertPlistEntry(xmlText, key, valueXml) {
  const rootDictMatch = xmlText.match(/<plist\b[^>]*>\s*<dict>/);
  if (!rootDictMatch) {
    throw new Error('Некорректная структура Info.plist: не найден корневой <dict>');
  }
  const rootStart = rootDictMatch.index + rootDictMatch[0].length;
  const rootCloseRe = /<\/dict>\s*<\/plist>/;
  const rootCloseMatch = rootCloseRe.exec(xmlText);
  if (!rootCloseMatch) {
    throw new Error('Некорректная структура Info.plist: не найден </dict></plist>');
  }

  let cursor = rootStart;
  const rootEnd = rootCloseMatch.index;
  while (cursor < rootEnd) {
    while (cursor < rootEnd && /\s/.test(xmlText[cursor])) cursor += 1;
    if (cursor >= rootEnd) break;
    if (xmlText.startsWith('<!--', cursor)) {
      const commentEnd = xmlText.indexOf('-->', cursor + 4);
      if (commentEnd === -1) break;
      cursor = commentEnd + 3;
      continue;
    }
    const keyMatch = xmlText.slice(cursor, rootEnd).match(/^<key>([\s\S]*?)<\/key>/);
    if (!keyMatch) break;
    const keyLineStart = xmlText.lastIndexOf('\n', cursor) + 1;
    const indent = (xmlText.slice(keyLineStart, cursor).match(/^[ \t]*/) || ['\t'])[0];
    const keyName = keyMatch[1];
    const afterKey = cursor + keyMatch[0].length;
    const valEnd = findPlistValueEnd(xmlText, afterKey);
    if (valEnd === -1 || valEnd > rootEnd) break;

    if (keyName === key) {
      const replacement = `${indent}<key>${key}</key>\n${formatPlistValue(valueXml, indent)}`;
      return xmlText.slice(0, keyLineStart) + replacement + xmlText.slice(valEnd);
    }
    cursor = valEnd;
  }

  const indent = '\t';
  const entry = `${indent}<key>${key}</key>\n${formatPlistValue(valueXml, indent)}\n`;
  return xmlText.slice(0, rootCloseMatch.index) + entry + xmlText.slice(rootCloseMatch.index);
}

function patchInfoPlistXml(xmlText, { version, build }) {
  let next = xmlText;
  const bgModesXml = [
    '<array>',
    '\t<string>bluetooth-central</string>',
    '\t<string>audio</string>',
    '</array>'
  ].join('\n');

  next = upsertPlistEntry(next, 'UIBackgroundModes', bgModesXml);
  next = upsertPlistEntry(next, 'NSBluetoothAlwaysUsageDescription', `<string>${escapeXml(BT_USAGE_DESCRIPTION)}</string>`);
  next = upsertPlistEntry(next, 'NSBluetoothPeripheralUsageDescription', `<string>${escapeXml(BT_USAGE_DESCRIPTION)}</string>`);
  next = upsertPlistEntry(next, 'UIFileSharingEnabled', '<true/>');
  next = upsertPlistEntry(next, 'LSSupportsOpeningDocumentsInPlace', '<true/>');
  next = upsertPlistEntry(next, 'CFBundleDisplayName', '<string>M73 Diag</string>');
  next = upsertPlistEntry(next, 'CFBundleName', '<string>M73 Diag</string>');

  if (version) {
    next = upsertPlistEntry(next, 'CFBundleShortVersionString', `<string>${escapeXml(version)}</string>`);
  }
  if (build) {
    next = upsertPlistEntry(next, 'CFBundleVersion', `<string>${escapeXml(build)}</string>`);
  }

  return next;
}

function prepareWebAssets(outDir) {
  for (const relPath of WEB_RUNTIME_FILES) {
    const src = path.join(ROOT_DIR, relPath);
    if (!fs.existsSync(src)) {
      throw new Error(`Отсутствует обязательный веб-файл для iOS-сборки: ${relPath}`);
    }
  }

  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });

  for (const relPath of WEB_RUNTIME_FILES) {
    const src = path.join(ROOT_DIR, relPath);
    const dst = path.join(outDir, relPath);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
  }

  if (fs.existsSync(path.join(outDir, 'sw.js'))) {
    throw new Error('sw.js не должен попадать в www/ нативного iOS-приложения');
  }

  console.log(`[prepare-ios] Скопировано ${WEB_RUNTIME_FILES.length} файлов в ${outDir}`);
  return WEB_RUNTIME_FILES.slice();
}

function postSyncIos({ iosDir, version, build }) {
  const appDir = path.join(iosDir, 'App', 'App');
  const plistPath = path.join(appDir, 'Info.plist');
  const capConfigPath = path.join(appDir, 'capacitor.config.json');
  const capSpmPath = path.join(iosDir, 'App', 'CapApp-SPM', 'Package.swift');

  if (!fs.existsSync(capConfigPath)) {
    throw new Error(`Не найден ${capConfigPath}`);
  }

  const capConfig = JSON.parse(fs.readFileSync(capConfigPath, 'utf8'));
  const classList = Array.isArray(capConfig.packageClassList) ? capConfig.packageClassList : [];
  if (!classList.includes('M73BlePlugin')) {
    throw new Error(
      `В ${capConfigPath} отсутствует M73BlePlugin в packageClassList (найдено: ${JSON.stringify(classList)})`
    );
  }

  const podfilePath = path.join(iosDir, 'App', 'Podfile');
  if (fs.existsSync(capSpmPath)) {
    const spmText = fs.readFileSync(capSpmPath, 'utf8');
    if (!spmText.includes('M73BlePlugin')) {
      throw new Error(`В ${capSpmPath} не подключён локальный пакет M73BlePlugin`);
    }
  } else if (fs.existsSync(podfilePath)) {
    const podText = fs.readFileSync(podfilePath, 'utf8');
    if (!podText.includes('M73BlePlugin') && !podText.includes('m73-ble-plugin')) {
      throw new Error(`В ${podfilePath} не подключён локальный pod M73BlePlugin`);
    }
  }

  if (!fs.existsSync(plistPath)) {
    throw new Error(`Не найден ${plistPath}`);
  }

  if (process.platform === 'darwin') {
    execFileSync('plutil', ['-convert', 'xml1', plistPath], { stdio: 'inherit' });
  }

  const rawPlist = fs.readFileSync(plistPath, 'utf8');
  const patchedPlist = patchInfoPlistXml(rawPlist, { version, build });
  fs.writeFileSync(plistPath, patchedPlist, 'utf8');

  if (process.platform === 'darwin') {
    execFileSync('plutil', ['-lint', plistPath], { stdio: 'inherit' });
  }

  const iconSrc = path.join(ROOT_DIR, 'icon-512.png');
  const iconSetDir = path.join(appDir, 'Assets.xcassets', 'AppIcon.appiconset');
  const iconDst = path.join(iconSetDir, 'AppIcon-512@2x.png');
  if (fs.existsSync(iconSrc) && fs.existsSync(iconSetDir)) {
    fs.copyFileSync(iconSrc, iconDst);
    if (process.platform === 'darwin') {
      execFileSync('sips', ['-z', '1024', '1024', iconDst], { stdio: 'inherit' });
    }
    console.log(`[prepare-ios] Иконка обновлена: ${iconDst}`);
  }

  console.log(`[prepare-ios] Info.plist и конфиг плагина M73BlePlugin проверены (${iosDir})`);
}

const isCli = Boolean(process.argv[1]) && path.resolve(process.argv[1]) === __filename;
if (isCli) {
  try {
    const args = parseArgs(process.argv);
    if (args.postSync) {
      postSyncIos(args);
    } else {
      prepareWebAssets(args.outDir);
    }
  } catch (err) {
    console.error(`[prepare-ios] Ошибка: ${err.message}`);
    process.exit(1);
  }
}

export {
  WEB_RUNTIME_FILES,
  patchInfoPlistXml,
  prepareWebAssets,
  postSyncIos
};
