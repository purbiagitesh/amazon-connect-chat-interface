#!/usr/bin/env node
'use strict';
/** Prepare brand assets/configuration for single-brand or multi-brand testing. */
const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');
// When delivered outside scripts/, use the location of the script itself as project root.
const PROJECT_ROOT = path.basename(__dirname) === 'scripts' ? ROOT : __dirname;
const BRANDS_DIR = path.join(PROJECT_ROOT, 'brands');
const LOCAL_DIR = path.join(PROJECT_ROOT, 'local-testing');
const OUTPUT_ROOT = path.join(LOCAL_DIR, 'brand-assets');
const IGNORED_ASSET_FILES = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini']);
const FONT_FORMAT_MAP = { woff2: 'woff2', woff: 'woff', ttf: 'truetype', otf: 'opentype' };
const FONT_WEIGHT_MAP = { thin: 100, th: 100, hairline: 100, extralight: 200, ultralight: 200, light: 300, lt: 300, regular: 400, roman: 400, rg: 400, book: 400, normal: 400, medium: 500, md: 500, semibold: 600, demibold: 600, sb: 600, bold: 700, bd: 700, extrabold: 800, ultrabold: 800, black: 900, blk: 900, heavy: 900 };
function parseArgs() {
  const args = Object.create(null);
  for (const arg of process.argv.slice(2)) {
    if (!arg.startsWith('--')) continue;
    const index = arg.indexOf('=');
    const key = index < 0 ? arg.slice(2) : arg.slice(2, index);
    args[key] = index < 0 ? true : arg.slice(index + 1);
  }
  return args;
}
function validatePathSegment(value, label) {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(value)) {
    throw new Error(`Invalid ${label}: only letters, numbers, hyphens and underscores are allowed`);
  }
  return value;
}
function isMissing(error) { return error && error.code === 'ENOENT'; }
function readDirOrEmpty(dir) {
  try { return fs.readdirSync(dir, { withFileTypes: true }); }
  catch (error) { if (isMissing(error)) return []; throw error; }
}
function readJsonOrDefault(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) { if (isMissing(error)) return fallback; throw error; }
}
function requireRegularFile(file) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile()) throw new Error(`Expected regular file: ${file}`);
  return file;
}
function requireDirectory(dir) {
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory()) throw new Error(`Expected directory (not symlink): ${dir}`);
  return dir;
}
function validateBrandEnv(brandName, envName) {
  validatePathSegment(brandName, 'brand');
  validatePathSegment(envName, 'environment');
  const brandPath = path.join(BRANDS_DIR, brandName);
  const envFile = path.join(brandPath, 'config', `env.${envName}.json`);
  requireDirectory(brandPath);
  requireDirectory(path.join(brandPath, 'config'));
  requireRegularFile(envFile);
  return { brandPath, envFile };
}
function getAllBrandNames() {
  return readDirOrEmpty(BRANDS_DIR).filter(e => e.isDirectory() && !e.name.startsWith('_') && /^[a-zA-Z0-9_-]+$/.test(e.name)).map(e => e.name);
}
function listBrands() {
  const brands = getAllBrandNames();
  if (!brands.length) console.log(' No brands configured yet. Use "npm run create-brand" to create one.');
  else brands.forEach(brand => console.log(` - ${brand}`));
}
function getBrandEnvNames(brandPath) {
  return readDirOrEmpty(path.join(brandPath, 'config'))
    .filter(e => e.isFile() && /^env\.[a-zA-Z0-9_-]+\.json$/.test(e.name))
    .map(e => e.name.slice(4, -5));
}
function listEnvironments(brandName) {
  const envs = getBrandEnvNames(path.join(BRANDS_DIR, validatePathSegment(brandName, 'brand')));
  if (!envs.length) console.log(' No configurations found');
  else envs.forEach(env => console.log(` - ${env}`));
}
function copyDirSync(src, dest) {
  let entries;
  try { entries = fs.readdirSync(src, { withFileTypes: true }); }
  catch (error) { if (isMissing(error)) return false; throw error; }
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of entries) {
    if (IGNORED_ASSET_FILES.has(entry.name)) continue;
    const srcPath = path.join(src, entry.name), destPath = path.join(dest, entry.name);
    if (entry.isSymbolicLink()) throw new Error(`Symbolic links are not allowed in brand assets: ${srcPath}`);
    if (entry.isDirectory()) copyDirSync(srcPath, destPath);
    else if (entry.isFile()) fs.copyFileSync(srcPath, destPath);
  }
  return true;
}
function getFontFamilyName(value) {
  if (!value) return 'CustomFont';
  return value.split(',')[0].trim().replace(/^[\x27"]|[\x27"]$/g, '') || 'CustomFont';
}
function getFontFamilyFromPath(relativePath) {
  const ignored = new Set(['ttf', 'otf', 'woff', 'woff2', 'assets', 'fonts']);
  const parts = relativePath.split('/').filter(Boolean);
  for (let i = parts.length - 1; i >= 0; i--) {
    const part = parts[i];
    if (part.includes('.') || ignored.has(part.toLowerCase())) continue;
    return part.replace(/_/g, ' ').trim() || 'CustomFont';
  }
  return 'CustomFont';
}
function inferFontFamilyFromBrandPath(brandPath, fallback = 'CustomFont') {
  const ignored = new Set(['ttf', 'otf', 'woff', 'woff2']);
  for (const dir of [path.join(brandPath, 'assets', 'fonts'), path.join(brandPath, 'Fonts')]) {
    const child = readDirOrEmpty(dir).find(e => e.isDirectory() && !ignored.has(e.name.toLowerCase()));
    if (child) return child.name.replace(/_/g, ' ').trim() || fallback;
  }
  return fallback;
}
function getResolvedFontFamily(fontFamilyString, fontFiles, brandPath = null) {
  const detected = Array.isArray(fontFiles) ? fontFiles.find(f => f.familyName && f.familyName !== 'CustomFont')?.familyName : null;
  if (detected) return detected;
  if (brandPath) {
    const inferred = inferFontFamilyFromBrandPath(brandPath);
    if (inferred && inferred !== 'CustomFont') return inferred;
  }
  if (fontFamilyString && !['TTF', 'OTF', 'WOFF', 'WOFF2'].includes(fontFamilyString)) return getFontFamilyName(fontFamilyString);
  return 'CustomFont';
}
function parseFontWeightStyle(fileName) {
  const parts = fileName.replace(/\.[^.]+$/, '').split(/[-_\s]+/).filter(Boolean);
  const last = (parts[parts.length - 1] || '').toLowerCase();
  let style = 'normal', token = last;
  const match = last.match(/(italic|oblique|it)$/);
  if (match) { style = match[1] === 'oblique' ? 'oblique' : 'italic'; token = last.slice(0, -match[1].length); }
  return { weight: FONT_WEIGHT_MAP[token] || 400, style };
}
function stripFontsSourcePrefix(relativePath) {
  const parts = relativePath.split('/').filter(Boolean);
  while (parts.length && ['fonts', 'assets'].includes(parts[0].toLowerCase())) parts.shift();
  return parts.join('/');
}
function getFontFaceDescriptors(fontFiles, resolvedFontFamily, assetsBasePath = './brand-assets') {
  if (!fontFiles || !fontFiles.length) return [];
  return [...fontFiles].sort((a, b) => a.ext.localeCompare(b.ext)).map(font => ({
    family: resolvedFontFamily, format: FONT_FORMAT_MAP[font.ext] || 'truetype', ext: font.ext,
    url: assetsBasePath + '/fonts/' + stripFontsSourcePrefix(font.relativePath),
    ...parseFontWeightStyle(font.name)
  }));
}
function getBrandFontFiles(brandPath) {
  const supported = new Set(['.ttf', '.woff', '.woff2', '.otf']);
  const files = [], seen = new Set();
  function scanDir(directory, parentRelative = '') {
    const scanned = [];
    for (const entry of readDirOrEmpty(directory)) {
      if (entry.isSymbolicLink()) throw new Error(`Symbolic link in font directory: ${path.join(directory, entry.name)}`);
      const entryPath = path.join(directory, entry.name);
      const relativePath = path.join(parentRelative, entry.name).replace(/\\/g, '/');
      if (entry.isDirectory()) scanned.push(...scanDir(entryPath, relativePath));
      else if (entry.isFile() && supported.has(path.extname(entry.name).toLowerCase())) {
        const ext = path.extname(entry.name).slice(1).toLowerCase();
        scanned.push({ name: entry.name, relativePath, ext, familyName: getFontFamilyFromPath(relativePath) });
      }
    }
    return scanned;
  }
  for (const dir of [path.join(brandPath, 'Fonts'), path.join(brandPath, 'assets', 'fonts')]) {
    for (const file of scanDir(dir, path.relative(brandPath, dir).replace(/\\/g, '/'))) {
      const key = `${file.relativePath}:${file.ext}`;
      if (!seen.has(key)) { seen.add(key); files.push(file); }
    }
  }
  return files;
}
function getBrandColorPalette(brandThemeDir, widgetConfig = {}) {
  const file = path.join(brandThemeDir, 'colors.json');
  let colors = {};
  try { colors = readJsonOrDefault(file, {}); }
  catch (error) { console.warn(' Failed to parse colors.json:', error.message); }
  const primary = colors.primary || {};
  const primary500 = primary['500'] || widgetConfig.primaryColor || '#3F5773';
  const primary800 = primary['800'] || primary500, primary900 = primary['900'] || primary800;
  return { ...colors, primary500, primary800, primary900 };
}
function assetUrl(brandPath, candidates, base = './brand-assets') {
  const assets = path.join(brandPath, 'assets');
  for (const rel of candidates) {
    const file = path.join(assets, rel);
    try { if (fs.lstatSync(file).isFile()) return `${base}/${rel}`; }
    catch (error) { if (!isMissing(error)) throw error; }
  }
  return null;
}
function getBrandLogoUrl(p, b = './brand-assets') { return assetUrl(p, ['images/logo.svg', 'images/logo.png', 'logo.svg', 'logo.png'], b); }
function getClientAvatarUrl(p, b = './brand-assets') { return assetUrl(p, ['images/avatar.svg', 'images/avatar.png', 'avatar.svg', 'avatar.png'], b); }
function getClientSendIconUrl(p, b = './brand-assets') { return assetUrl(p, ['images/send-icon.svg', 'images/send-icon.png', 'send-icon.svg', 'send-icon.png'], b); }
function getBrandLauncherIconUrl(p, b = './brand-assets') { return assetUrl(p, ['images/launcher-icon.svg', 'images/launcher-icon.png'], b); }
function buildBrandInfoData(brandName, envName, config, logoUrl, fontFiles = [], resolvedFontFamily = null, colorPalette = {}, avatarUrl = null, sendIconUrl = null, assetsBasePath = './brand-assets', iconUrl = null) {
  const finalFontFamily = resolvedFontFamily || getResolvedFontFamily(config.widget?.fontFamily, fontFiles);
  const info = {
    brand: brandName, environment: envName, generatedAt: new Date().toISOString(), config: {
      ...config.widget, brandName: config.header.brandName, fontFamily: finalFontFamily,
      fontFaces: getFontFaceDescriptors(fontFiles, finalFontFamily, assetsBasePath),
      header: config.header || {}, disclaimer: config.disclaimer || {}, colors: colorPalette,
      apiGatewayEndpoint: config.aws?.apiGatewayEndpoint || '', instanceId: config.aws?.instanceId || '',
      contactFlowId: config.aws?.contactFlowId || '', region: config.aws?.region || ''
    }
  };
  const assets = {};
  if (logoUrl) assets.logo = logoUrl;
  if (avatarUrl) assets.avatar = avatarUrl;
  if (sendIconUrl) assets.sendIcon = sendIconUrl;
  if (iconUrl) assets.icon = iconUrl;
  if (Object.keys(assets).length) info.assets = assets;
  return info;
}
function prepareAllBrands() {
  console.log('\n Preparing ALL brands for runtime brand resolution\n');
  let brandCount = 0, envCount = 0;
  for (const brandName of getAllBrandNames()) {
    const brandPath = path.join(BRANDS_DIR, brandName);
    const envNames = getBrandEnvNames(brandPath);
    if (!envNames.length) { console.warn(` Skipping "${brandName}" - no env.*.json config files found`); continue; }
    const brandOutDir = path.join(OUTPUT_ROOT, brandName), assetsBasePath = `./brand-assets/${brandName}`;
    const theme = path.join(brandPath, 'theme');
    copyDirSync(path.join(brandPath, 'assets'), brandOutDir);
    copyDirSync(theme, path.join(brandOutDir, 'theme'));
    copyDirSync(path.join(brandPath, 'Fonts'), path.join(brandOutDir, 'fonts'));
    copyDirSync(path.join(brandPath, 'assets', 'fonts'), path.join(brandOutDir, 'fonts'));
    const fontFiles = getBrandFontFiles(brandPath);
    const logo = getBrandLogoUrl(brandPath, assetsBasePath), avatar = getClientAvatarUrl(brandPath, assetsBasePath);
    const send = getClientSendIconUrl(brandPath, assetsBasePath), icon = getBrandLauncherIconUrl(brandPath, assetsBasePath);
    const palette = getBrandColorPalette(theme, {});
    for (const envName of envNames) {
      const configFile = path.join(brandPath, 'config', `env.${envName}.json`);
      requireRegularFile(configFile);
      const config = JSON.parse(fs.readFileSync(configFile, 'utf8'));
      const resolved = getResolvedFontFamily(config.widget.fontFamily, fontFiles, brandPath);
      config.widget.fontFamily = resolved;
      const out = path.join(brandOutDir, envName);
      fs.mkdirSync(out, { recursive: true });
      const info = buildBrandInfoData(brandName, envName, config, logo, fontFiles, resolved, palette, avatar, send, assetsBasePath, icon);
      fs.writeFileSync(path.join(out, 'brandInfo.json'), JSON.stringify(info, null, 2));
      envCount++;
    }
    console.log(` ${brandName} (${envNames.join(', ')})`); brandCount++;
  }
  console.log(`\n Prepared ${brandCount} brand(s), ${envCount} brand/env combination(s)`);
  console.log(' Output: local-testing/brand-assets/<brand>/<env>/brandInfo.json');
  console.log(' Run "npm run dev" and open local-testing/hostedWidget.html to test\n');
}
function cleanFlatAssets() {
  const known = new Set(getAllBrandNames());
  // Do not follow symlinks in the output root; this is a destructive operation.
  try { requireDirectory(OUTPUT_ROOT); }
  catch (error) { if (isMissing(error)) return; throw error; }
  for (const entry of fs.readdirSync(OUTPUT_ROOT, { withFileTypes: true })) {
    if (known.has(entry.name) && entry.isDirectory()) continue;
    // rmSync removes the symlink itself, not its target. Never traverse it.
    fs.rmSync(path.join(OUTPUT_ROOT, entry.name), { recursive: true, force: true });
  }
  console.log(' Cleaned previous brand assets');
}
function validateColor(value) {
  if (typeof value !== 'string' || !/^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(value)) {
    throw new Error('Invalid --primaryColor: expected a hex color such as #3F5773');
  }
  return value;
}
function applyColorsOverride(args, themeDir) {
  if (args.colorsFile) {
    if (typeof args.colorsFile !== 'string') throw new Error('--colorsFile requires a path');
    const source = path.resolve(args.colorsFile);
    try {
      requireRegularFile(source);
      const data = fs.readFileSync(source, 'utf8');
      JSON.parse(data); // reject malformed configuration before publishing
      fs.mkdirSync(themeDir, { recursive: true });
      fs.writeFileSync(path.join(themeDir, 'colors.json'), data);
      console.log(' Applied colors file to brand theme');
    } catch (error) {
      if (isMissing(error)) console.warn(' colors file not found:', source);
      else throw error;
    }
  } else if (args.primaryColor) {
    const color = validateColor(args.primaryColor);
    const colorsPath = path.join(themeDir, 'colors.json');
    const colors = readJsonOrDefault(colorsPath, {});
    colors.primary = colors.primary || {};
    colors.primary['500'] = color;
    fs.mkdirSync(themeDir, { recursive: true });
    fs.writeFileSync(colorsPath, JSON.stringify(colors, null, 2));
    console.log(' Updated brand primary color to', color);
  }
}
function main() {
  const args = parseArgs();
  if (args.help || args.h) {
    console.log(`Brand Environment Preparation Script\n\nUsage:\n  npm run prepare-brand -- --brand=<brand-name> --env=<environment>\n  node scripts/prepare-brand.js --brand=<brand-name> --env=<environment>\n\nOptions:\n  --brand Brand folder name (required unless --all/--list)\n  --env Environment name (required unless --all/--list)\n  --all Prepare EVERY brand/env into brand-namespaced output\n  --list List all available brands\n  --help Show this help message\n\nExamples:\n  npm run prepare-brand -- --brand=abc-corp --env=dev\n  npm run prepare-brand -- --all\n  npm run prepare-brand -- --list`);
    return;
  }
  if (args.list) { console.log('\n Available Brands:\n'); listBrands(); return; }
  if (args.all) { prepareAllBrands(); return; }
  if (!args.brand || !args.env) throw new Error('Missing required arguments: --brand and --env');
  const brandName = validatePathSegment(args.brand, 'brand'), envName = validatePathSegment(args.env, 'environment');
  console.log(`\n Preparing environment for brand: ${brandName} (${envName})\n`);
  const { brandPath, envFile } = validateBrandEnv(brandName, envName);
  const config = JSON.parse(fs.readFileSync(envFile, 'utf8'));
  const assets = path.join(brandPath, 'assets'), theme = path.join(brandPath, 'theme');
  const fonts = path.join(brandPath, 'Fonts'), assetFonts = path.join(assets, 'fonts');
  cleanFlatAssets();
  if (copyDirSync(assets, OUTPUT_ROOT)) console.log(' Copied brand assets');
  applyColorsOverride(args, theme);
  if (copyDirSync(theme, path.join(OUTPUT_ROOT, 'theme'))) console.log(' Copied theme files');
  const copiedFonts = copyDirSync(fonts, path.join(OUTPUT_ROOT, 'fonts'));
  const copiedAssetFonts = copyDirSync(assetFonts, path.join(OUTPUT_ROOT, 'fonts'));
  if (copiedFonts || copiedAssetFonts) console.log(' Copied font assets');
  const fontFiles = getBrandFontFiles(brandPath);
  const resolved = getResolvedFontFamily(config.widget.fontFamily, fontFiles, brandPath);
  config.widget.fontFamily = resolved;
  console.log(' Detected font files:', fontFiles.length);
  console.log(' Font file samples:', fontFiles.slice(0, 4).map(f => f.relativePath).join(', '));
  console.log(' Resolved font family:', resolved);
  console.log(' Resolved color palette:', getBrandColorPalette(theme, config.widget));
  fs.writeFileSync(path.join(PROJECT_ROOT, '.brand-env'), JSON.stringify({ brand: brandName, env: envName }, null, 2));
  console.log(`\n Environment ready! Brand: ${brandName}, Env: ${envName}`);
  console.log(' Run "npm run dev" to start the development server\n');
}
try { main(); } catch (error) { console.error('Brand preparation failed:', error.message); process.exitCode = 1; }
