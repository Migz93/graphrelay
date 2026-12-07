# Microsoft To Do

## List Views And Enrollment

**To Do** shows enrolled and unenrolled lists. All available lists are cached on a schedule. Open a list to view its synced titles in alphabetical order, including any GraphRelay prefixes. Completed items stay in a collapsed section. On a grouped list, turn on **Show Groups** to see open items under their group headings with the prefixes hidden. This view defaults to off and remembers your choice for each list in the current browser. An unenrolled list can be viewed, refreshed on demand and cleaned up once through **Duplicates**.

Select **Enroll List** from the list and confirm. Enrollment starts with grouping, title capitalization and automatic cleanup off. Use **List Settings → General** for capitalization, automatic cleanup, the sync override and unenrollment. Use **Grouping** for the profile, prefix style and **Keep Prefixes on Completed Items**. **Save List Settings** stores the settings and keeps the dialog open. Title changes are applied in the background. Set the default polling interval in **Settings → To Do → General**. Enrolled lists can override it. [Sync](sync.md)

## Grouping And Formatting

1. In **List Settings → Grouping**, choose a shared profile and select named or numeric prefixes.
2. Set the list to **Alphabetical** in Microsoft To Do on each device. Named prefixes look like `03 Frozen · Peas`. Number-only prefixes use two digits (`03 · Peas`) or three digits (`003 · Peas`). All items in the same group share its number, based on the group’s position in the profile. Existing numeric prefixes update on the next sync.
3. In GraphRelay, select an open item to change its group. The saved match lives in the shared profile under **Settings → To Do → Groupings**. Every list using it picks up the rule on its next sync. **Sync Now** runs the current list immediately.

By default, GraphRelay removes its tracked prefixes from completed items on the next sync, including items already completed. Any edits to the name after the prefix are preserved. Turn on **Keep Prefixes on Completed Items** to retain prefixes that are still present. If you reopen an item, GraphRelay groups it again on the next sync when grouping is enabled.

The **Groceries** profile is included. You can create other profiles, reorder groups, change matches and enable singular/plural matching per group. Export profiles by copying their JSON files. [Grouping profile files](grouping-profiles.md)

**List Settings → General → Capitalize Each Word** applies to open item names and works with grouping off. **View Activity** shows title changes and duplicate removals. Older per-list group corrections are ignored.

During sync, unknown open items from enrolled lists with grouping enabled are saved under **Other** in their shared profile. Open **Settings → To Do → Groupings**, select Other, and drag an item into the correct group, then save. Discoveries use the profile’s quantity and plural matching options and are deduplicated across lists and repeated syncs. Known matches are preserved. Removing an unknown entry does not suppress discovery: it can return on the next sync while the item remains open. If a sync adds entries while the editor is open, reopen Groupings before saving a stale draft.

## Duplicate Cleanup

1. Open **Duplicates** to preview groups, the kept copy and the copies proposed for removal.
2. Confirm **Remove Proposed Duplicates**. You can close and reopen the dialog to see progress or final totals during the current server run.
3. For continuous cleanup, enroll the list and enable **Automatic Duplicate Cleanup** in General. It takes effect on the next regular sync or when you select **Sync Now**.

Grouping prefixes added by GraphRelay are excluded from the duplicate key. Matching ignores case and repeated spaces. Names with different quantities or other meaningful text remain distinct. Cleanup prefers an open copy. When all copies are completed it keeps the most recent one. Copies with notes, attachments, checklist steps or an unreadable checklist are skipped. GraphRelay rechecks candidates before deleting and reports removed, skipped and failed counts. [Maintenance](maintenance.md)

## Unenrollment

In **List Settings → General**, select **Unenroll List** beside **Save List Settings**, then select **Are You Sure?** to confirm. GraphRelay removes its tracked prefixes from open and completed items before ending automation. If restoration fails partway, list automation pauses until you retry. Successful unenrollment removes the list’s local settings and title tracking. The shared profile stays available to other lists.
