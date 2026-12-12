import { Events, Notice, Plugin, TFile } from "obsidian";

import { processBookmarkAssets } from "./asset-handler";
import { getBookmarkTitle } from "./bookmark-utils";
import {
  DeletionSettings,
  countDeletionResults,
  determineDeletionActions,
} from "./deletion-handler";
import { resolveBookmarkFilePath, sanitizeFileName, toTakenPathKey } from "./filename-utils";
import { shouldIncludeBookmark } from "./filter-utils";
import {
  HoarderApiClient,
  HoarderBookmark,
  HoarderHighlight,
  PaginatedBookmarks,
} from "./hoarder-client";
import { buildBookmarkListsMap } from "./list-utils";
import { contentHasChanged, extractNotesSection } from "./markdown-utils";
import { SyncStats, buildSyncMessage } from "./message-utils";
import { shouldPushLocalNotesToRemote } from "./note-sync-utils";
import { DEFAULT_SETTINGS, HoarderSettingTab, HoarderSettings } from "./settings";
import {
  DEFAULT_TEMPLATE,
  NOTE_BLOCK_END,
  NOTE_BLOCK_START,
  buildTemplateContext,
  renderWithFallback,
} from "./template-renderer";

export default class HoarderPlugin extends Plugin {
  settings!: HoarderSettings;
  syncIntervalId!: number;
  isSyncing: boolean = false;
  skippedFiles: number = 0;
  events: Events = new Events();
  private modificationTimeout: number | null = null;
  private lastSyncedNotes: string | null = null;
  private client: HoarderApiClient | null = null;

  async onload() {
    await this.loadSettings();

    // Initialize the SDK client
    this.initializeClient();

    // Add settings tab
    this.addSettingTab(new HoarderSettingTab(this.app, this));

    // Add command to trigger sync
    this.addCommand({
      id: "trigger-hoarder-sync",
      name: "Sync Bookmarks",
      callback: async () => {
        const result = await this.syncBookmarks();
        new Notice(result.message);
      },
    });

    // Register file modification event
    this.registerEvent(
      this.app.vault.on("modify", (file) => {
        if (
          this.settings.syncNotesToHoarder &&
          file.path.startsWith(this.settings.syncFolder) &&
          file.path.endsWith(".md") &&
          file instanceof TFile
        ) {
          if (this.modificationTimeout) {
            window.clearTimeout(this.modificationTimeout);
          }
          this.modificationTimeout = window.setTimeout(() => {
            void this.handleFileModification(file);
          }, 2000);
        }
      })
    );

    // Start periodic sync
    this.startPeriodicSync();
  }

  onunload() {
    // Clear the sync interval when plugin is disabled
    if (this.syncIntervalId) {
      window.clearInterval(this.syncIntervalId);
    }
    // Clear any pending modification timeout
    if (this.modificationTimeout) {
      window.clearTimeout(this.modificationTimeout);
    }
  }

  async loadSettings() {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
    await this.migrateApiKeyToSecretStorage();
  }

  /** Move a legacy plaintext API key from data.json into Obsidian's SecretStorage. */
  private async migrateApiKeyToSecretStorage() {
    const { apiKey, apiKeySecretName } = this.settings;
    if (!apiKey || apiKeySecretName) return;

    try {
      const storage = this.app.secretStorage;
      // Don't clobber an unrelated secret that already uses our preferred id
      let id = "karakeep-api-key";
      for (let n = 2; storage.getSecret(id) !== null && storage.getSecret(id) !== apiKey; n++) {
        id = `karakeep-api-key-${n}`;
      }
      storage.setSecret(id, apiKey);
      this.settings.apiKeySecretName = id;
      this.settings.apiKey = "";
      await this.saveData(this.settings);
    } catch (error) {
      // Leave the plaintext key in place so syncing keeps working
      console.warn("[Hoarder] Could not migrate API key to SecretStorage:", error);
    }
  }

  /** Resolve the API key: SecretStorage first, then any not-yet-migrated legacy key. */
  getApiKey(): string {
    const { apiKeySecretName, apiKey } = this.settings;
    if (apiKeySecretName) {
      return this.app.secretStorage.getSecret(apiKeySecretName) ?? "";
    }
    return apiKey;
  }

  async saveSettings() {
    await this.saveData(this.settings);
    // Reinitialize client when settings change
    this.initializeClient();
  }

  startPeriodicSync() {
    // Clear existing interval if any
    if (this.syncIntervalId) {
      window.clearInterval(this.syncIntervalId);
    }

    // Convert minutes to milliseconds
    const interval = this.settings.syncIntervalMinutes * 60 * 1000;

    void this.syncBookmarks();

    this.syncIntervalId = window.setInterval(() => {
      void this.syncBookmarks();
    }, interval);
  }

  async fetchBookmarks(cursor?: string, limit: number = 100): Promise<PaginatedBookmarks> {
    if (!this.client) {
      throw new Error("Client not initialized");
    }

    const template = this.settings.useCustomTemplate ? this.settings.customTemplate : "";
    const needsHtmlContent = template.includes("content_html");

    return await this.client.getBookmarks({
      limit,
      cursor: cursor || undefined,
      archived: this.settings.excludeArchived ? false : undefined,
      favourited: this.settings.onlyFavorites ? true : undefined,
      includeContent: needsHtmlContent || undefined,
    });
  }

  async fetchAllBookmarks(includeArchived: boolean = false): Promise<HoarderBookmark[]> {
    if (!this.client) {
      throw new Error("Client not initialized");
    }

    const allBookmarks: HoarderBookmark[] = [];
    let cursor: string | undefined;

    do {
      const data = await this.client.getBookmarks({
        limit: 100,
        cursor: cursor || undefined,
        archived: includeArchived ? undefined : false,
        favourited: this.settings.onlyFavorites ? true : undefined,
      });

      allBookmarks.push(...(data.bookmarks || []));
      cursor = data.nextCursor || undefined;
    } while (cursor);

    return allBookmarks;
  }

  async extractNotesFromFile(
    filePath: string
  ): Promise<{ currentNotes: string | null; originalNotes: string | null }> {
    try {
      const file = this.app.vault.getAbstractFileByPath(filePath);
      if (!(file instanceof TFile)) {
        return { currentNotes: null, originalNotes: null };
      }

      const metadata = this.app.metadataCache.getFileCache(file)?.frontmatter;
      const originalNotes = metadata?.original_note ?? null;
      const content = await this.app.vault.adapter.read(filePath);

      // 1. Comment block (custom templates using noteBlock)
      const blockMatch = content.match(
        new RegExp(`${NOTE_BLOCK_START}\\n([\\s\\S]*?)\\n${NOTE_BLOCK_END}`)
      );
      if (blockMatch) {
        return { currentNotes: blockMatch[1], originalNotes };
      }

      // 2. ## Notes section (default template)
      const sectionNotes = extractNotesSection(content);
      if (sectionNotes !== null) {
        return { currentNotes: sectionNotes, originalNotes };
      }

      // 3. Frontmatter note field (last resort)
      return { currentNotes: metadata?.note ?? null, originalNotes };
    } catch (error) {
      console.error("Error reading file:", error);
      return { currentNotes: null, originalNotes: null };
    }
  }

  async updateBookmarkInHoarder(bookmarkId: string, note: string): Promise<boolean> {
    try {
      if (!this.client) {
        throw new Error("Client not initialized");
      }

      await this.client.updateBookmark(bookmarkId, { note });
      return true;
    } catch (error) {
      console.error("Error updating bookmark in Hoarder:", error);
      return false;
    }
  }

  private setSyncing(value: boolean) {
    this.isSyncing = value;
    this.events.trigger("sync-state-change", value);
  }

  async getLocalBookmarkFiles(): Promise<Map<string, string>> {
    const bookmarkFiles = new Map<string, string>();
    const folderPath = this.settings.syncFolder;

    if (!(await this.app.vault.adapter.exists(folderPath))) {
      return bookmarkFiles;
    }

    const files = this.app.vault.getMarkdownFiles();
    for (const file of files) {
      if (file.path.startsWith(folderPath) && file.path.endsWith(".md")) {
        const metadata = this.app.metadataCache.getFileCache(file)?.frontmatter;
        const bookmarkId = metadata?.bookmark_id;
        if (bookmarkId) {
          bookmarkFiles.set(bookmarkId, file.path);
        }
      }
    }

    return bookmarkFiles;
  }

  async handleDeletedAndArchivedBookmarks(
    localBookmarkFiles: Map<string, string>,
    activeBookmarkIds: Set<string>,
    archivedBookmarkIds: Set<string>
  ): Promise<{ deleted: number; archived: number; tagged: number; archivedHandled: number }> {
    const deletionSettings: DeletionSettings = {
      syncDeletions: this.settings.syncDeletions,
      deletionAction: this.settings.deletionAction,
      handleArchivedBookmarks: this.settings.handleArchivedBookmarks,
      archivedBookmarkAction: this.settings.archivedBookmarkAction,
    };

    const localBookmarkIds = Array.from(localBookmarkFiles.keys());
    const instructions = determineDeletionActions(
      localBookmarkIds,
      activeBookmarkIds,
      archivedBookmarkIds,
      deletionSettings
    );

    // Execute each instruction
    for (const instruction of instructions) {
      const filePath = localBookmarkFiles.get(instruction.bookmarkId);
      if (!filePath) continue;

      const file = this.app.vault.getAbstractFileByPath(filePath);
      if (!(file instanceof TFile)) continue;

      try {
        switch (instruction.action) {
          case "delete": {
            await this.app.fileManager.trashFile(file);
            break;
          }
          case "archive": {
            const archiveFolder =
              instruction.reason === "deleted"
                ? this.settings.archiveFolder
                : this.settings.archivedBookmarkFolder;
            if (instruction.reason === "archived" && file.path.startsWith(`${archiveFolder}/`)) {
              break;
            }
            await this.moveToArchiveFolder(file, archiveFolder);
            break;
          }
          case "tag": {
            const tag =
              instruction.reason === "deleted"
                ? this.settings.deletionTag
                : this.settings.archivedBookmarkTag;
            await this.addDeletionTag(file, tag);
            break;
          }
        }
      } catch (error) {
        console.error(`Error handling bookmark ${instruction.bookmarkId}:`, error);
      }
    }

    return countDeletionResults(instructions);
  }

  async moveToArchiveFolder(file: TFile, archiveFolder: string): Promise<void> {
    if (!archiveFolder) {
      throw new Error("Archive folder not configured");
    }

    // Already in the archive folder, nothing to do
    if (file.path.startsWith(`${archiveFolder}/`)) {
      return;
    }

    // Create archive folder if it doesn't exist
    if (!(await this.app.vault.adapter.exists(archiveFolder))) {
      await this.app.vault.createFolder(archiveFolder);
    }

    // Generate new path in archive folder
    const fileName = file.name;
    const newPath = `${archiveFolder}/${fileName}`;

    // Handle name conflicts
    let finalPath = newPath;
    let counter = 1;
    while (await this.app.vault.adapter.exists(finalPath)) {
      const nameWithoutExt = fileName.replace(/\.md$/, "");
      finalPath = `${archiveFolder}/${nameWithoutExt}-${counter}.md`;
      counter++;
    }

    await this.app.fileManager.renameFile(file, finalPath);
  }

  async addDeletionTag(file: TFile, tag: string): Promise<void> {
    if (!tag) {
      throw new Error("Tag not configured");
    }

    await this.app.fileManager.processFrontMatter(file, (frontmatter) => {
      if (!frontmatter.tags) {
        frontmatter.tags = [];
      }

      // Ensure tags is an array
      if (typeof frontmatter.tags === "string") {
        frontmatter.tags = [frontmatter.tags];
      }

      // Add tag if not already present
      if (!frontmatter.tags.includes(tag)) {
        frontmatter.tags.push(tag);
      }
    });
  }

  async syncBookmarks(): Promise<{ success: boolean; message: string }> {
    if (this.isSyncing) {
      return { success: false, message: "Sync already in progress" };
    }

    if (!this.getApiKey()) {
      return { success: false, message: "Hoarder API key not configured" };
    }

    this.setSyncing(true);
    let totalBookmarks = 0;
    this.skippedFiles = 0;
    let updatedInHoarder = 0;
    let excludedByTags = 0;
    let includedByTags = 0;
    let skippedNoHighlights = 0;

    try {
      // Create sync folder if it doesn't exist
      const folderPath = this.settings.syncFolder;
      if (!(await this.app.vault.adapter.exists(folderPath))) {
        await this.app.vault.createFolder(folderPath);
      }

      // Get existing local bookmark files for deletion detection
      const localBookmarkFiles = await this.getLocalBookmarkFiles();
      const takenPaths = new Set(Array.from(localBookmarkFiles.values(), toTakenPathKey));

      // Fetch all bookmarks to distinguish between active, archived, and deleted
      const activeBookmarks = await this.fetchAllBookmarks(false); // Only active bookmarks
      const allBookmarks = await this.fetchAllBookmarks(true); // All bookmarks including archived

      const activeBookmarkIds = new Set(activeBookmarks.map((b) => b.id));
      const archivedBookmarkIds = new Set(
        allBookmarks.filter((b) => b.archived && !activeBookmarkIds.has(b.id)).map((b) => b.id)
      );

      // Fetch all highlights in bulk if enabled or if filtering by highlights
      let highlightsByBookmarkId = new Map<string, HoarderHighlight[]>();
      let bookmarkIdsWithHighlights = new Set<string>();
      if (
        (this.settings.syncHighlights || this.settings.onlyBookmarksWithHighlights) &&
        this.client
      ) {
        try {
          const allHighlights = await this.client.getAllHighlights();

          // Group highlights by bookmark ID
          for (const highlight of allHighlights) {
            if (!highlightsByBookmarkId.has(highlight.bookmarkId)) {
              highlightsByBookmarkId.set(highlight.bookmarkId, []);
            }
            highlightsByBookmarkId.get(highlight.bookmarkId)!.push(highlight);
            bookmarkIdsWithHighlights.add(highlight.bookmarkId);
          }
        } catch (error) {
          console.error("Error fetching highlights in bulk:", error);
          // Continue without highlights rather than failing the entire sync
        }
      }

      // Fetch list membership in bulk if enabled. Iterating lists (cheap, few per user)
      // and paginating each list's bookmarks is far cheaper than querying per-bookmark
      // list membership, since bookmark counts are typically much larger than list counts.
      let bookmarkListsMap = new Map<string, string[]>();
      if (this.settings.syncLists && this.client) {
        try {
          const { lists } = await this.client.getLists();
          bookmarkListsMap = await buildBookmarkListsMap(lists, (listId) =>
            this.client!.getAllListBookmarkIds(listId)
          );
        } catch (error) {
          console.error("Error fetching lists in bulk:", error);
          // Continue without lists rather than failing the entire sync
        }
      }

      let cursor: string | undefined;

      do {
        const result = await this.fetchBookmarks(cursor);
        const bookmarks = result.bookmarks || [];
        cursor = result.nextCursor || undefined;

        // Process each bookmark
        for (const bookmark of bookmarks) {
          // Skip if filtering by highlights and bookmark has no highlights
          if (
            this.settings.onlyBookmarksWithHighlights &&
            !bookmarkIdsWithHighlights.has(bookmark.id)
          ) {
            skippedNoHighlights++;
            continue;
          }

          // Get bookmark tags for filtering
          const bookmarkTags = bookmark.tags.map((tag) => tag.name.toLowerCase());

          // Check if bookmark should be included based on tag filters
          const filterResult = shouldIncludeBookmark(
            bookmarkTags,
            this.settings.includedTags.map((t) => t.toLowerCase()),
            this.settings.excludedTags.map((t) => t.toLowerCase()),
            bookmark.favourited
          );

          if (!filterResult.include) {
            excludedByTags++;
            continue;
          }

          // Count included bookmarks when using include filter
          if (this.settings.includedTags.length > 0) {
            includedByTags++;
          }

          const title = getBookmarkTitle(bookmark);
          const fileName = resolveBookmarkFilePath(
            folderPath,
            sanitizeFileName(title, bookmark.createdAt),
            bookmark.id,
            localBookmarkFiles,
            takenPaths
          );

          // Get highlights and lists for this bookmark from pre-fetched maps
          const highlights = highlightsByBookmarkId.get(bookmark.id) || [];
          const lists = bookmarkListsMap.get(bookmark.id);

          const fileExists = await this.app.vault.adapter.exists(fileName);

          if (fileExists) {
            // Check if we need to update the file
            const file = this.app.vault.getAbstractFileByPath(fileName);
            if (file instanceof TFile) {
              const metadata = this.app.metadataCache.getFileCache(file)?.frontmatter;

              // Check if we should update existing files based on user setting
              if (!this.settings.updateExistingFiles) {
                // User has disabled updates to existing files
                this.skippedFiles++;
                continue;
              }

              // Check for local changes to notes if bi-directional sync is enabled
              if (this.settings.syncNotesToHoarder) {
                const { currentNotes, originalNotes } = await this.extractNotesFromFile(fileName);
                const remoteNotes = bookmark.note || "";

                if (
                  currentNotes !== null &&
                  shouldPushLocalNotesToRemote({
                    currentNotes,
                    originalNotes,
                    remoteNotes,
                  })
                ) {
                  const updated = await this.updateBookmarkInHoarder(bookmark.id, currentNotes);
                  if (updated) {
                    updatedInHoarder++;
                    bookmark.note = currentNotes; // Update the bookmark object with local notes
                    this.lastSyncedNotes = currentNotes; // Track this to avoid re-syncing
                  }
                }
              }

              // Generate new content and compare with existing
              const newContent = await this.formatBookmarkAsMarkdown(
                bookmark,
                title,
                highlights,
                lists
              );
              const existingContent = await this.app.vault.adapter.read(fileName);

              if (contentHasChanged(existingContent, newContent)) {
                // Content has actually changed, update the file
                await this.app.vault.adapter.write(fileName, newContent);
                totalBookmarks++;
              } else {
                // Content is semantically identical, skip writing to preserve mtime
                this.skippedFiles++;
              }
            }
          } else {
            const content = await this.formatBookmarkAsMarkdown(bookmark, title, highlights, lists);
            await this.app.vault.create(fileName, content);
            // Claim the name, so a later bookmark with the same title in this sync gets a suffix.
            localBookmarkFiles.set(bookmark.id, fileName);
            takenPaths.add(toTakenPathKey(fileName));
            totalBookmarks++;
          }
        }
      } while (cursor);

      // Handle deleted/archived bookmarks
      const deletionResults = await this.handleDeletedAndArchivedBookmarks(
        localBookmarkFiles,
        activeBookmarkIds,
        archivedBookmarkIds
      );

      // Update last sync timestamp
      this.settings.lastSyncTimestamp = Date.now();
      await this.saveSettings();

      const stats: SyncStats = {
        totalBookmarks,
        skippedFiles: this.skippedFiles,
        updatedInHoarder,
        excludedByTags,
        includedByTags,
        includedTagsEnabled: this.settings.includedTags.length > 0,
        skippedNoHighlights,
        deletionResults,
      };
      const message = buildSyncMessage(stats);

      return {
        success: true,
        message,
      };
    } catch (error) {
      console.error("Error syncing bookmarks:", error);
      return {
        success: false,
        message: `Error syncing: ${error instanceof Error ? error.message : String(error)}`,
      };
    } finally {
      this.setSyncing(false);
      this.skippedFiles = 0;
    }
  }

  async formatBookmarkAsMarkdown(
    bookmark: HoarderBookmark,
    title: string,
    highlights?: HoarderHighlight[],
    lists?: string[]
  ): Promise<string> {
    const { content: assetContent, frontmatter: assetsFm } = await processBookmarkAssets(
      this.app,
      bookmark,
      title,
      this.client,
      this.settings
    );

    const context = buildTemplateContext(
      bookmark,
      title,
      highlights,
      assetContent,
      assetsFm,
      this.settings,
      lists
    );

    const template =
      this.settings.useCustomTemplate && this.settings.customTemplate
        ? this.settings.customTemplate
        : DEFAULT_TEMPLATE;

    return renderWithFallback(template, context);
  }

  private async handleFileModification(file: TFile) {
    try {
      const { currentNotes, originalNotes } = await this.extractNotesFromFile(file.path);

      const currentNotesStr = currentNotes || "";
      const originalNotesStr = originalNotes || "";

      if (currentNotesStr === this.lastSyncedNotes) {
        return;
      }

      const metadata = this.app.metadataCache.getFileCache(file)?.frontmatter;
      const bookmarkId = metadata?.bookmark_id;
      if (!bookmarkId) {
        return;
      }

      if (originalNotes === null) {
        const frontmatterNote = metadata?.note || "";

        if (currentNotesStr !== frontmatterNote) {
          const success = await this.updateBookmarkInHoarder(bookmarkId, currentNotesStr);
          if (success) {
            this.lastSyncedNotes = currentNotesStr;

            window.setTimeout(() => {
              void (async () => {
                try {
                  const { currentNotes: latestNotes, originalNotes: currentOriginalNotes } =
                    await this.extractNotesFromFile(file.path);
                  if (latestNotes === currentNotesStr && currentOriginalNotes !== currentNotesStr) {
                    await this.app.fileManager.processFrontMatter(file, (frontmatter) => {
                      frontmatter["original_note"] = currentNotesStr;
                    });
                  }
                } catch (error) {
                  console.error("[Hoarder] Error updating frontmatter:", error);
                }
              })();
            }, 5000);

            new Notice("Notes synced to Hoarder");
          } else {
            console.error("[Hoarder] Failed to update bookmark in Hoarder");
          }
        }
        return;
      }

      if (currentNotesStr !== originalNotesStr) {
        const updated = await this.updateBookmarkInHoarder(bookmarkId, currentNotesStr);
        if (updated) {
          this.lastSyncedNotes = currentNotesStr;

          window.setTimeout(() => {
            void (async () => {
              try {
                const { currentNotes: latestNotes, originalNotes: currentOriginalNotes } =
                  await this.extractNotesFromFile(file.path);
                if (latestNotes === currentNotesStr && currentOriginalNotes !== currentNotesStr) {
                  await this.app.fileManager.processFrontMatter(file, (frontmatter) => {
                    frontmatter["original_note"] = currentNotesStr;
                  });
                }
              } catch (error) {
                console.error("[Hoarder] Error updating frontmatter:", error);
              }
            })();
          }, 5000);

          new Notice("Notes synced to Hoarder");
        } else {
          console.error("[Hoarder] Failed to update bookmark in Hoarder");
          new Notice("Failed to sync notes to Hoarder");
        }
      }
    } catch (error) {
      console.error("[Hoarder] Error handling file modification:", error);
      new Notice("Failed to sync notes to Hoarder");
    }
  }

  private initializeClient() {
    const apiKey = this.getApiKey();
    if (!apiKey || !this.settings.apiEndpoint) {
      this.client = null;
    } else {
      this.client = new HoarderApiClient(
        this.settings.apiEndpoint,
        apiKey,
        this.settings.useObsidianRequest
      );
    }
  }
}
