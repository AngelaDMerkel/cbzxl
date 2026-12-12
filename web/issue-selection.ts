export interface SelectableIssue {
  id: number;
  archive_id: string | null;
  retryable: boolean;
  retryableIssues: number;
}

// In "all" mode remember exceptions only, including those on other pages.
// An explicit selection never turns into a live "all" filter implicitly.
export class IssueSelection {
  private all = false;
  private exceptions = new Map<number, SelectableIssue>();

  selectAll(value: boolean) {
    this.all = value;
    this.exceptions.clear();
  }

  has(id: number) {
    return this.all !== this.exceptions.has(id);
  }

  select(item: SelectableIssue, value: boolean) {
    if (value === this.all) this.exceptions.delete(item.id);
    else this.exceptions.set(item.id, item);
  }

  counts(page: { total: number; retryable: number }) {
    const byArchive = new Map<string, number>();
    let affected = 0;
    for (const item of this.exceptions.values()) {
      if (!item.retryable || !item.archive_id) continue;
      const count = (byArchive.get(item.archive_id) ?? 0) + 1;
      byArchive.set(item.archive_id, count);
      // A retry is excluded only when every matching issue for that
      // archive is unchecked. Otherwise it still has one job target.
      if (count === (this.all ? item.retryableIssues : 1)) affected++;
    }
    return {
      selected: this.all ? page.total - this.exceptions.size : this.exceptions.size,
      retryable: this.all ? page.retryable - affected : affected,
    };
  }

  payload() {
    const ids = [...this.exceptions.keys()];
    if (!this.all) return { ids };
    return ids.length ? { all: true, excludeIds: ids } : { all: true };
  }
}
