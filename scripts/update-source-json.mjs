#!/usr/bin/env node
/**
 * Обновление SideStore source.json новым релизом .ipa с вычислением size и sha256.
 * Пример:
 *   node scripts/update-source-json.mjs --version 57.1 --build 42 --ipa PrioraDiagM73-v57.1-unsigned.ipa --download-url https://...
 */

import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

function parseArgs(argv) {
  const args = {
    version: '',
    build: '1',
    ipa: '',
    downloadUrl: '',
    notes: '',
    date: '',
    sourcePath: path.join(ROOT_DIR, 'source.json')
  };

  for (let i = 2; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--version' && i + 1 < argv.length) {
      args.version = String(argv[++i]).replace(/^v/i, '').trim();
    } else if (token === '--build' && i + 1 < argv.length) {
      args.build = String(argv[++i]).trim();
    } else if (token === '--ipa' && i + 1 < argv.length) {
      args.ipa = path.resolve(argv[++i]);
    } else if (token === '--download-url' && i + 1 < argv.length) {
      args.downloadUrl = String(argv[++i]).trim();
    } else if (token === '--notes' && i + 1 < argv.length) {
      args.notes = String(argv[++i]);
    } else if (token === '--date' && i + 1 < argv.length) {
      args.date = String(argv[++i]).trim();
    } else if (token === '--source' && i + 1 < argv.length) {
      args.sourcePath = path.resolve(argv[++i]);
    } else {
      throw new Error(`Неизвестный аргумент: ${token}`);
    }
  }

  if (!args.version) throw new Error('Не указан --version');
  if (!args.ipa) throw new Error('Не указан --ipa');
  if (!args.downloadUrl) throw new Error('Не указан --download-url');
  return args;
}

function updateSourceJson(opts) {
  if (!fs.existsSync(opts.ipa)) {
    throw new Error(`Файл .ipa не найден: ${opts.ipa}`);
  }
  if (!fs.existsSync(opts.sourcePath)) {
    throw new Error(`Файл source.json не найден: ${opts.sourcePath}`);
  }

  const ipaBytes = fs.readFileSync(opts.ipa);
  const sha256 = crypto.createHash('sha256').update(ipaBytes).digest('hex');
  const size = ipaBytes.length;

  const source = JSON.parse(fs.readFileSync(opts.sourcePath, 'utf8'));
  if (!Array.isArray(source.apps) || source.apps.length === 0) {
    throw new Error('Некорректный source.json: отсутствует apps[0]');
  }

  const app = source.apps[0];
  // Apple Developer Portal / SideStore отклоняют не-ASCII символы в appIdName (Error 10)
  if (!app.name || /[^\x20-\x7E]/.test(app.name)) {
    app.name = 'M73 Diag';
  }
  const existingVersions = Array.isArray(app.versions) ? app.versions : [];
  const dateStr = opts.date || new Date().toISOString();

  const entry = {
    version: opts.version,
    buildVersion: String(opts.build || '1'),
    date: dateStr,
    localizedDescription: opts.notes || `Выпуск v${opts.version} (сборка ${opts.build || '1'})`,
    downloadURL: opts.downloadUrl,
    size,
    sha256,
    minOSVersion: '14.0'
  };

  // SideStore ожидает самую свежую версию в versions[0];
  // дедуплицируем также по downloadURL, чтобы при перезапуске CI на том же теге не оставалось записей со старым sha256
  const filtered = existingVersions.filter(
    (v) => !(
      v && (
        (v.version === entry.version && String(v.buildVersion || '') === entry.buildVersion) ||
        (v.downloadURL && v.downloadURL === entry.downloadURL)
      )
    )
  );
  app.versions = [entry, ...filtered].slice(0, 10);

  fs.writeFileSync(opts.sourcePath, `${JSON.stringify(source, null, 2)}\n`, 'utf8');
  console.log(`[update-source-json] Обновлён ${opts.sourcePath}: v${entry.version} (${entry.buildVersion}), ${size} байт, sha256=${sha256}`);
  return entry;
}

const isCli = Boolean(process.argv[1]) && path.resolve(process.argv[1]) === __filename;
if (isCli) {
  try {
    const args = parseArgs(process.argv);
    updateSourceJson(args);
  } catch (err) {
    console.error(`[update-source-json] Ошибка: ${err.message}`);
    process.exit(1);
  }
}

export { updateSourceJson };
