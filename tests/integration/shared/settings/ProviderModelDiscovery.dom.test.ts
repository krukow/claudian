/** @vitest-environment jsdom */
import { fireEvent, within } from '@testing-library/dom';

import { ProviderModelCatalogController } from '@/core/providers/models/ProviderModelCatalog';
import { renderProviderModelsSection } from '@/shared/settings/ProviderModelsSection';

it('announces discovery and gives the loading status a paint before an explicit refresh', async () => {
  let release!: () => void;
  const first = new Promise<void>(resolve => { release = resolve; });
  const rows = [{ id: 'one', name: 'One' }];
  const discover = vi.fn(async () => { await first; return { changed: true }; });
  const catalog = new ProviderModelCatalogController({
    providerName: 'Example',
    store: {
      read: () => ({ enabled: true, aliases: {}, selectedIds: ['one'], models: rows }),
      async write() { throw new Error('Unexpected selection change'); },
      notifyChatOptionsChanged() {},
    },
    discover,
  });
  const container = document.body.createDiv();
  const section = renderProviderModelsSection(container, 'example', 'Example', catalog);
  const ui = within(container);
  const status = ui.getByRole('status');
  try {
    expect(status.textContent).toBe('Loading Example models…');
    expect(container.querySelector('details')?.getAttribute('aria-busy')).toBe('true');
    release();
    await catalog.refresh();
    expect(status.textContent).toBe('1 available');
    const frames: FrameRequestCallback[] = [];
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation(fn => frames.push(fn));
    rows.length = 0;
    fireEvent.click(ui.getByRole('button', { name: 'Refresh' }));
    expect(status.textContent).toBe('Loading Example models…');
    frames.shift()!(0);
    expect(discover).toHaveBeenCalledTimes(1);
    frames.shift()!(16);
    await catalog.refresh();
    expect(discover).toHaveBeenCalledTimes(2);
    expect(status.textContent).toBe('No Example models reported. Check your configuration and click Discover.');
    expect(container.querySelector('details')?.getAttribute('aria-busy')).toBe('false');
  } finally {
    release();
    section.dispose();
    await catalog.dispose();
    vi.restoreAllMocks();
    container.remove();
  }
});
