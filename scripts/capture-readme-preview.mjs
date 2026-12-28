import { access, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { chromium } from 'playwright';

const ROOT = process.cwd();
const OUT_DIR = path.join(ROOT, 'docs', 'readme');
const APP_URL = process.env.README_APP_URL || 'https://papo-reto-beige.vercel.app';
const CHROME_PATH = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

const getLaunchOptions = async () => {
  if (process.env.PLAYWRIGHT_EXECUTABLE_PATH) {
    return { executablePath: process.env.PLAYWRIGHT_EXECUTABLE_PATH };
  }

  try {
    await access(CHROME_PATH);
    return { executablePath: CHROME_PATH };
  } catch {
    return {};
  }
};

const waitForApp = async (page) => {
  await page.goto(APP_URL, { waitUntil: 'domcontentloaded', timeout: 45_000 });
  await page.getByRole('heading', { name: 'Na pauta', exact: true }).waitFor({ timeout: 45_000 });
  await page.waitForTimeout(2_000);
};

// Foto oficial que demora ou falha não pode derrubar a tarefa: espera até 10 s e segue.
const waitForVisibleImages = async (page) => {
  await page.waitForFunction(() => [...globalThis.document.images].every((image) => {
    const { top, bottom } = image.getBoundingClientRect();
    return image.complete || bottom <= 0 || top >= globalThis.innerHeight;
  }), undefined, { timeout: 10_000 }).catch((error) => {
    console.warn(`Imagens ainda carregando na captura: ${error.name}`);
  });
};

const capture = async (page, name) => {
  await waitForVisibleImages(page);
  await page.screenshot({
    path: path.join(OUT_DIR, `preview-${name}.png`),
    fullPage: false,
  });
};

const main = async () => {
  await mkdir(OUT_DIR, { recursive: true });
  const browser = await chromium.launch({ headless: true, ...(await getLaunchOptions()) });
  const context = await browser.newContext({
    viewport: { width: 1600, height: 1000 },
    deviceScaleFactor: 1,
    locale: 'pt-BR',
    colorScheme: 'light',
  });
  const page = await context.newPage();

  await page.addInitScript(() => {
    globalThis.localStorage.setItem('paporeto_user_location', 'SP');
    globalThis.localStorage.setItem('paporeto_location_auto_prompt_at', String(Date.now()));
    globalThis.localStorage.setItem('paporeto_dark_mode', 'false');
  });

  await waitForApp(page);
  await page.addStyleTag({
    content: '*, *::before, *::after { animation-duration: 0s !important; transition-duration: 0s !important; }',
  });
  await capture(page, 'mural');

  await page.getByRole('button', { name: 'Políticos', exact: true }).first().click();
  await page.getByRole('navigation', { name: 'Seções de Políticos' }).getByRole('button', { name: /^Partidos/ }).click();
  await page.getByRole('heading', { name: 'Direita', exact: true }).waitFor({ timeout: 30_000 });
  await page.waitForTimeout(1_000);
  await capture(page, 'partidos');

  await page.getByRole('navigation', { name: 'Seções de Políticos' }).getByRole('button', { name: /^Todos/ }).click();
  const firstPolitician = page.getByRole('button', { name: /^Ver perfil de / }).first();
  await firstPolitician.waitFor({ timeout: 30_000 });
  const profileCache = page
    .waitForResponse((response) => response.url().includes('/api/profile-cache?type=politician'), { timeout: 15_000 })
    .catch(() => null);
  await firstPolitician.click();
  await page.getByRole('heading', { name: 'Ficha parlamentar', exact: true }).waitFor({ timeout: 45_000 });
  // O título aparece antes dos dados. O aviso de carregamento só surge depois da resposta do
  // cache de perfil, então a ordem é: resposta, aviso, fim do aviso.
  await profileCache;
  await page.waitForTimeout(1_000);
  await page.locator('[role="status"].fixed').waitFor({ state: 'hidden', timeout: 60_000 });
  await capture(page, 'perfil');

  await page.getByRole('button', { name: 'Números', exact: true }).first().click();
  await page.getByRole('heading', { name: 'Cadeiras por partido', exact: true }).waitFor({ timeout: 30_000 });
  await page.waitForTimeout(1_000);
  await capture(page, 'graficos');

  await browser.close();
};

await main();
