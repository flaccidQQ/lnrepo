import { CheerioAPI, load as parseHTML } from 'cheerio';
import { fetchApi } from '@libs/fetch';
import { Plugin } from '@/types/plugin';
import { Filters, FilterTypes } from '@libs/filterInputs';
import { NovelStatus } from '@libs/novelStatus';
import {
  assertNoChallenge,
  checkResponse,
  createPluginError,
  PluginError,
  type PluginErrorCode,
} from '@libs/pluginError';

type FirestoreTimestamp = {
  seconds?: number;
};

type FlightNovel = {
  id?: string;
  title?: string;
  authorName?: string;
  genres?: string[];
  status?: string;
  coverImageURL?: string;
  createdAt?: FirestoreTimestamp;
  publishedAt?: FirestoreTimestamp;
  totalViews?: number;
  showChapterNumberPrefix?: boolean;
};

type FlightChapter = {
  id?: string;
  title?: string;
  chapterNumber?: number;
  createdAt?: FirestoreTimestamp;
};

type FlightNovelPage = {
  novel: FlightNovel;
  chapters: FlightChapter[];
};

const slashPattern = /^\/+|\/+$/g;
const scriptStylePattern = /<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi;
const flightPushPattern = /self\.__next_f\.push\(\[1,("(?:\\.|[^"\\])*")\]\)/g;

/**
 * AbertoVerse is a Next.js App Router site backed by Firestore.
 *
 * - Listing:      `/novels` renders every novel on one page; search, genre,
 *                 status and sort are all applied client-side, so the plugin
 *                 filters the embedded `novels` array itself.
 * - Novel page:   `/novels/<id>`. The SSR HTML only renders the first 15
 *                 chapter links; the full list lives in the RSC flight payload.
 * - Chapter page: `/novels/<id>/chapter/<chapterId>`, body in
 *                 `.markdown-content`. Chapter ids are not always equal to the
 *                 chapter number, so paths are built from `id`.
 *
 * Unknown novels and chapters answer 200 with an empty shell, not 404.
 */
class AbertoVerse implements Plugin.PluginBase {
  id = 'abertoverse';
  name = 'AbertoVerse';
  version = '1.0.0';
  icon = 'src/en/abertoverse/icon.png';
  site = 'https://abertoverse.com/';

  private clean(path: string): string {
    return path.replace(slashPattern, '');
  }

  private async fetchHtml(
    url: string,
    notFoundCode: PluginErrorCode,
  ): Promise<string> {
    const res = checkResponse(await fetchApi(url), { notFoundCode });
    const html = await res.text();
    assertNoChallenge(html, url, res.url);
    return html;
  }

  private parseDocument(html: string): CheerioAPI {
    return parseHTML(html.replace(scriptStylePattern, ''));
  }

  /** Decodes the `self.__next_f.push` chunks and parses every JSON row. */
  private findInFlight<T>(
    html: string,
    key: string,
    match: (record: Record<string, unknown>) => boolean,
  ): T | undefined {
    const chunks: string[] = [];
    let push: RegExpExecArray | null;
    flightPushPattern.lastIndex = 0;
    while ((push = flightPushPattern.exec(html)) !== null) {
      try {
        chunks.push(JSON.parse(push[1]));
      } catch {
        continue;
      }
    }
    for (const line of chunks.join('').split('\n')) {
      if (line.indexOf(key) === -1) continue;
      const colon = line.indexOf(':');
      if (colon === -1) continue;
      try {
        const found = this.walk(JSON.parse(line.slice(colon + 1)), match);
        if (found) return found as T;
      } catch {
        continue;
      }
    }
    return undefined;
  }

  private walk(
    node: unknown,
    match: (record: Record<string, unknown>) => boolean,
  ): Record<string, unknown> | undefined {
    if (!node || typeof node !== 'object') return undefined;
    if (Array.isArray(node)) {
      for (const item of node) {
        const found = this.walk(item, match);
        if (found) return found;
      }
      return undefined;
    }
    const record = node as Record<string, unknown>;
    if (match(record)) return record;
    for (const k in record) {
      const found = this.walk(record[k], match);
      if (found) return found;
    }
    return undefined;
  }

  private parseStatus(status: string | undefined): string {
    switch ((status || '').toLowerCase()) {
      case 'ongoing':
        return NovelStatus.Ongoing;
      case 'completed':
        return NovelStatus.Completed;
      case 'hiatus':
      case 'on hiatus':
        return NovelStatus.OnHiatus;
      case 'dropped':
      case 'cancelled':
        return NovelStatus.Cancelled;
      default:
        return NovelStatus.Unknown;
    }
  }

  private publishedSeconds(novel: FlightNovel): number {
    return novel.publishedAt?.seconds ?? novel.createdAt?.seconds ?? 0;
  }

  private toNovelItem(novel: FlightNovel): Plugin.NovelItem {
    return {
      name: novel.title || 'Untitled',
      path: `novels/${novel.id}`,
      cover: novel.coverImageURL || undefined,
    };
  }

  private async fetchAllNovels(): Promise<FlightNovel[]> {
    const html = await this.fetchHtml(
      this.site + 'novels',
      PluginError.NotFound,
    );
    const list = this.findInFlight<{ novels: FlightNovel[] }>(
      html,
      '"novels":[',
      r => Array.isArray(r.novels),
    );
    if (!list) {
      throw createPluginError(PluginError.InvalidResponse, {
        message: 'Could not find the novel list on AbertoVerse.',
        url: this.site + 'novels',
      });
    }
    return list.novels.filter(n => n.id);
  }

  async popularNovels(
    pageNo: number,
    {
      showLatestNovels,
      filters,
    }: Plugin.PopularNovelsOptions<typeof this.filters>,
  ): Promise<Plugin.NovelItem[]> {
    if (pageNo > 1) return [];

    let novels = await this.fetchAllNovels();
    const sort = showLatestNovels ? 'latest' : filters?.sort?.value;
    const genre = showLatestNovels ? '' : filters?.genre?.value;
    const status = showLatestNovels ? '' : filters?.status?.value;

    if (genre) {
      novels = novels.filter(n => (n.genres || []).indexOf(genre) !== -1);
    }
    if (status) {
      novels = novels.filter(
        n => (n.status || '').toLowerCase() === status.toLowerCase(),
      );
    }
    novels.sort((a, b) => {
      if (sort === 'latest') {
        return this.publishedSeconds(b) - this.publishedSeconds(a);
      }
      if (sort === 'oldest') {
        return this.publishedSeconds(a) - this.publishedSeconds(b);
      }
      return (b.totalViews || 0) - (a.totalViews || 0);
    });
    return novels.map(n => this.toNovelItem(n));
  }

  async parseNovel(novelPath: string): Promise<Plugin.SourceNovel> {
    const cleanPath = this.clean(novelPath);
    const url = this.site + cleanPath;
    const html = await this.fetchHtml(url, PluginError.NovelNotFound);
    const page = this.findInFlight<FlightNovelPage>(
      html,
      '"chapters":[',
      r =>
        Array.isArray(r.chapters) && !!r.novel && typeof r.novel === 'object',
    );
    const $ = this.parseDocument(html);
    const heading = $('h1').first().text().trim();
    const chapterLinks = $(`a[href^="/${cleanPath}/chapter/"]`);
    // Unknown novels render a 200 "Novel Not Found" page with no data.
    if (!page && !chapterLinks.length) {
      throw createPluginError(PluginError.NovelNotFound, { url });
    }

    const info: FlightNovel = page?.novel || {};
    const genres =
      info.genres ||
      $('h1')
        .parent()
        .find('span.rounded-full')
        .map((_, el) => $(el).text().trim())
        .get();

    const novel: Plugin.SourceNovel = {
      path: cleanPath,
      name: info.title || heading || 'Untitled',
      cover:
        info.coverImageURL ||
        $('img[src*="novel-covers"]').first().attr('src') ||
        undefined,
      author:
        info.authorName ||
        $('a[href^="/profile"]').first().text().trim() ||
        undefined,
      summary: $('h1').parent().find('p.leading-relaxed').first().text().trim(),
      genres: genres.join(', ') || undefined,
      status: this.parseStatus(info.status),
    };

    const prefix = info.showChapterNumberPrefix !== false;
    const chapters: Plugin.ChapterItem[] = [];
    for (const ch of page?.chapters || []) {
      if (!ch.id) continue;
      const title = (ch.title || '').trim();
      const num = ch.chapterNumber;
      let name = title;
      if (num !== undefined && (prefix || !title)) {
        name = title ? `Chapter ${num}: ${title}` : `Chapter ${num}`;
      }
      chapters.push({
        name: name || `Chapter ${ch.id}`,
        path: `${cleanPath}/chapter/${ch.id}`,
        releaseTime: ch.createdAt?.seconds
          ? new Date(ch.createdAt.seconds * 1000).toISOString()
          : null,
        chapterNumber: num,
      });
    }

    // The flight payload is missing: fall back to the SSR links (first page).
    if (!chapters.length) {
      chapterLinks.each((_, el) => {
        const href = $(el).attr('href');
        if (!href) return;
        chapters.push({
          name: $(el).find('h3').first().text().trim() || this.clean(href),
          path: this.clean(href),
        });
      });
    }

    novel.chapters = chapters;
    return novel;
  }

  async parseChapter(chapterPath: string): Promise<string> {
    const url = this.site + this.clean(chapterPath);
    const html = await this.fetchHtml(url, PluginError.ChapterNotFound);
    const $ = this.parseDocument(html);
    const content = $('.markdown-content').first();
    if (!content.length) {
      throw createPluginError(PluginError.ChapterNotFound, { url });
    }
    const text = content.html()?.trim();
    if (!text) {
      throw createPluginError(PluginError.EmptyContent, { url });
    }
    return text;
  }

  async searchNovels(
    searchTerm: string,
    pageNo: number,
  ): Promise<Plugin.NovelItem[]> {
    const query = searchTerm.trim().toLowerCase();
    if (pageNo > 1 || !query) return [];
    const novels = await this.fetchAllNovels();
    return novels
      .filter(
        n =>
          (n.title || '').toLowerCase().indexOf(query) !== -1 ||
          (n.authorName || '').toLowerCase().indexOf(query) !== -1,
      )
      .map(n => this.toNovelItem(n));
  }

  resolveUrl = (path: string) => this.site + this.clean(path);

  filters = {
    sort: {
      label: 'Sort By',
      value: 'views',
      options: [
        { label: 'Most Viewed', value: 'views' },
        { label: 'Latest First', value: 'latest' },
        { label: 'Oldest First', value: 'oldest' },
      ],
      type: FilterTypes.Picker,
    },
    status: {
      label: 'Status',
      value: '',
      options: [
        { label: 'All', value: '' },
        { label: 'Ongoing', value: 'Ongoing' },
        { label: 'Completed', value: 'Completed' },
      ],
      type: FilterTypes.Picker,
    },
    genre: {
      label: 'Genre',
      value: '',
      options: [
        { label: 'All', value: '' },
        { label: 'Action', value: 'Action' },
        { label: 'Adventure', value: 'Adventure' },
        { label: 'Fantasy', value: 'Fantasy' },
        { label: 'Martial Arts', value: 'Martial Arts' },
        { label: 'Mystery', value: 'Mystery' },
        { label: 'Romance', value: 'Romance' },
        { label: 'Sci-Fi', value: 'Sci-Fi' },
        { label: 'Slice of Life', value: 'Slice of Life' },
        { label: 'Xianxia', value: 'Xianxia' },
        { label: 'Xuanhuan', value: 'Xuanhuan' },
      ],
      type: FilterTypes.Picker,
    },
  } satisfies Filters;
}

export default new AbertoVerse();
