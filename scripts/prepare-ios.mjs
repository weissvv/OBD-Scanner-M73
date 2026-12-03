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
    } else if (token === '--out-dir' && argv[i + 1]) {
      args.outDir = path.resolve(argv[++i]);
    } else if (token === '--ios-dir' && argv[i + 1]) {
      args.iosDir = path.resolve(argv[++i]);
    } else if (token === '--version' && argv[i + 1]) {
      args.version = String(argv[++i]).replace(/^v/i, '').trim();
    } else if (token === '--build' && argv[i + 1]) {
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

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function upsertPlistEntry(xmlText, key, valueXml) {
  const escapedKey = escapeRegExp(key);
  const existingRe = new RegExp(
    `([ \\t]*)<key>${escapedKey}<\\/key>\\s*(?:<dict>[\\s\\S]*?<\\/dict>|<array>[\\s\\S]*?<\\/array>|<string>[\\s\\S]*?<\\/string>|<true\\/>|<false\\/>|<integer>[^<]*<\\/integer>|<real>[^<]*<\\/real>)`,
    'm'
  );

  if (existingRe.test(xmlText)) {
    return xmlText.replace(existingRe, (_, indent) => {
      const indentedVal = valueXml.includes('\n')
        ? valueXml.split('\n').map((line) => `${indent}${line}`).join('\n')
        : valueXml;
      return `${indent}<key>${key}</key>\n${indent}${indentedVal}`;
    });
  }

  const dictCloseRe = /<\/dict>\s*<\/plist>/;
  if (!dictCloseRe.test(xmlText)) {
    throw new Error('Некорректная структура Info.plist: не найден </dict></plist>');
  }

  const indent = '\t';
  const indentedVal = valueXml.includes('\n')
    ? valueXml.split('\n').map((line) => `${indent}${line}`).join('\n')
    : valueXml;
  const entry = `${indent}<key>${key}</key>\n${indent}${indentedVal}\n`;
  return xmlText.replace(dictCloseRe, `${entry}</dict>\n</plist>`);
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

  if (fs.existsSync(capSpmPath)) {
    const spmText = fs.readFileSync(capSpmPath, 'utf8');
    if (!spmText.includes('M73BlePlugin')) {
      throw new Error(`В ${capSpmPath} не подключён локальный пакет M73BlePlugin`);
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
