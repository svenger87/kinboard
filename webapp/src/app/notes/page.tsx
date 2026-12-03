"use client";

import { useState, useRef, useEffect, useMemo } from "react";
import { motion, AnimatePresence } from "framer-motion";
import {
  StickyNote,
  Plus,
  Trash2,
  Check,
  X,
  Loader2,
  Search,
  Pin,
  Edit3,
  PenLine,
  Type,
} from "lucide-react";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { FAB } from "@/components/fab";
import { noteStyle } from "@/lib/note-style";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { EmptyState } from "@/components/empty-state";
import { PageHeader } from "@/components/page-header";
import { ErrorState } from "@/components/error-state";
import { toast } from "sonner";
import { useQueryClient } from "@tanstack/react-query";
import { createClient } from "@/lib/db/client";
import { useFamilyStore } from "@/stores/family-store";
import { showUndoToast } from "@/lib/undo-toast";
import {
  useNotes,
  useCreateNote,
  useUpdateNote,
  useDeleteNote,
  useKeyboardShortcuts,
  useSwipeNavigation,
  usePeople,
  queryKeys,
} from "@/hooks";
import { useSetting } from "@/hooks/use-supabase-queries";
import { SETTINGS_KEYS } from "@/lib/settings-keys";
import {
  drawnStrokesOf,
  isDrawnNote,
  notePaperColor,
  parseNoteDress,
  saveAndSetDrawnNotePinned,
  saveDrawnNote,
  type DrawnNoteWrites,
  type NoteStroke,
} from "@/lib/note";
import { NoteEditor } from "@/components/note-editor";
import { NoteView } from "@/components/note-canvas";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { format } from "date-fns";
import { useTranslations } from "next-intl";
import type { Note } from "@/types/database";
import { useDateFnsLocale, useIntlLocale } from "@/hooks/use-intl-locale";
import { formatDay } from "@/lib/format-day";

// The generated types carry pinned/person_id/kind/strokes; the alias
// keeps the page's intent readable where it leans on them.
type NoteRow = Note & { pinned?: boolean | null; person_id?: string | null };

function NotesSkeleton() {
  return (
    <div className="columns-1 sm:columns-2 lg:columns-3 gap-4">
      {[1, 2, 3, 4, 5, 6].map((i) => (
        <Card key={i} className="break-inside-avoid mb-4 p-5">
          <Skeleton className="h-4 w-full mb-2" />
          <Skeleton className="h-4 w-3/4 mb-4" />
          <Skeleton className="h-3 w-1/3" />
        </Card>
      ))}
    </div>
  );
}

export default function NotesPage() {
  useKeyboardShortcuts();
  useSwipeNavigation();

  const t = useTranslations("notes");
  const tCommon = useTranslations("common");
  const dateLocale = useDateFnsLocale();
  const intlLocale = useIntlLocale();

  const { data: notes, isLoading, error, refetch } = useNotes();
  const createNote = useCreateNote();
  const updateNote = useUpdateNote();
  const deleteNote = useDeleteNote();
  const { data: people } = usePeople();
  const queryClient = useQueryClient();
  const { family } = useFamilyStore();

  // The family's dress for drawn notes (Settings → Notes), kept in the
  // family_note settings row: the editor writes on this paper and the
  // list shows drawn notes on it, like every other surface.
  const { data: savedDress } = useSetting<unknown>(SETTINGS_KEYS.familyNote, null);
  const paperColor = notePaperColor(parseNoteDress(savedDress));

  const [searchQuery, setSearchQuery] = useState("");
  const [isAdding, setIsAdding] = useState(false);
  const [newContent, setNewContent] = useState("");
  const [newAuthor, setNewAuthor] = useState<string>("none");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editContent, setEditContent] = useState("");
  const [editAuthor, setEditAuthor] = useState<string>("none");
  const [deleteNoteId, setDeleteNoteId] = useState<string | null>(null);
  // The drawn note in the canvas editor: a new one (noteId null) or an
  // existing record being added to, with the pin it currently wears.
  // The editor stands above the list, full width — a sheet of paper
  // wants room.
  const [drawSession, setDrawSession] = useState<{ noteId: string | null; initial: NoteStroke[]; pinned: boolean } | null>(null);
  const newNoteRef = useRef<HTMLTextAreaElement>(null);
  const editRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (isAdding && newNoteRef.current) {
      newNoteRef.current.focus();
    }
  }, [isAdding]);

  useEffect(() => {
    if (editingId && editRef.current) {
      editRef.current.focus();
      // Place cursor at end
      editRef.current.selectionStart = editRef.current.value.length;
    }
  }, [editingId]);

  const handleAdd = async () => {
    if (!newContent.trim()) return;
    try {
      await createNote.mutateAsync({
        content: newContent.trim(),
        person_id: newAuthor === "none" ? null : newAuthor,
      });
      setNewContent("");
      setNewAuthor("none");
      setIsAdding(false);
      toast.success(t("toastCreated"));
    } catch {
      toast.error(t("toastCreateFailed"));
    }
  };

  const handleStartEdit = (note: NoteRow) => {
    if (isDrawnNote(note)) {
      setDrawSession({ noteId: note.id, initial: drawnStrokesOf(note), pinned: !!note.pinned });
      return;
    }
    setEditingId(note.id);
    setEditContent(note.content);
    setEditAuthor(note.person_id ?? "none");
  };

  const handleSaveEdit = async () => {
    if (!editingId || !editContent.trim()) return;
    try {
      await updateNote.mutateAsync({
        id: editingId,
        content: editContent.trim(),
        person_id: editAuthor === "none" ? null : editAuthor,
      });
      setEditingId(null);
      setEditContent("");
      setEditAuthor("none");
      toast.success(t("toastUpdated"));
    } catch {
      toast.error(t("toastUpdateFailed"));
    }
  };

  // The canvas editor's writes against the notes table, in the shape
  // lib/note's save sequence takes. The mutations invalidate the list
  // on success, so a save lands everywhere the note shows; a failure
  // resolves false (or null) and the sequence decides what it means.
  const drawnWrites: DrawnNoteWrites = {
    create: async (strokes) => {
      try {
        const note = await createNote.mutateAsync({ content: "", kind: "drawn", strokes });
        return note.id;
      } catch {
        return null;
      }
    },
    replaceStrokes: async (id, strokes) => {
      try {
        await updateNote.mutateAsync({ id, strokes });
        return true;
      } catch {
        return false;
      }
    },
    setPinned: async (id, pinned) => {
      try {
        await updateNote.mutateAsync({ id, pinned });
        return true;
      } catch {
        return false;
      }
    },
  };

  // The canvas editor's save: the strokes become a new drawn record
  // or replace the strokes of the one being edited — saveDrawnNote
  // validates them on the way in, the same caps the parser enforces —
  // and the editor closes on the list it just changed.
  const handleDrawSave = async (strokes: NoteStroke[]): Promise<boolean> => {
    const wasNew = !drawSession?.noteId;
    const result = await saveDrawnNote(drawnWrites, drawSession?.noteId ?? null, strokes);
    if (!result.ok) {
      if (strokes.length > 0) {
        toast.error(wasNew ? t("toastCreateFailed") : t("toastUpdateFailed"));
      }
      return false;
    }
    toast.success(wasNew ? t("toastCreated") : t("toastUpdated"));
    setDrawSession(null);
    return true;
  };

  // The canvas editor's pin: save the drawing first, then move the
  // pin — the sequence is saveAndSetDrawnNotePinned's, so a pin never
  // points at unwritten strokes and an unpin never discards edits.
  // The editor stays open on the note: a note drawn in this session
  // is now the record the save made, wearing its new pin.
  const handleDrawTogglePin = async (strokes: NoteStroke[]): Promise<boolean> => {
    if (!drawSession) return false;
    const target = !drawSession.pinned;
    const result = await saveAndSetDrawnNotePinned(drawnWrites, drawSession.noteId, strokes, target);
    if (!result.ok) {
      if (result.stage === "pin") {
        toast.error(t("toastPinFailed"));
      } else if (strokes.length > 0) {
        toast.error(drawSession.noteId ? t("toastUpdateFailed") : t("toastCreateFailed"));
      }
      return false;
    }
    setDrawSession({ noteId: result.id, initial: result.strokes, pinned: target });
    toast.success(target ? t("toastPinned") : t("toastUnpinned"));
    return true;
  };

  const handleConfirmDelete = async () => {
    if (!deleteNoteId) return;
    const noteSnapshot = (notes as NoteRow[] | undefined)?.find(
      (n) => n.id === deleteNoteId
    );
    try {
      await deleteNote.mutateAsync(deleteNoteId);
      if (noteSnapshot) {
        showUndoToast({
          message: t("toastDeleted"),
          undoLabel: tCommon("undo"),
          errorMessage: tCommon("undoFailed"),
          onUndo: async () => {
            const supabase = createClient();

            const { error } = await supabase.from("notes").insert(noteSnapshot);
            if (error) throw error;
            if (family?.id) {
              queryClient.invalidateQueries({ queryKey: queryKeys.notes(family.id) });
            }
          },
        });
      } else {
        toast.success(t("toastDeleted"));
      }
    } catch {
      toast.error(t("toastDeleteFailed"));
    } finally {
      setDeleteNoteId(null);
    }
  };

  const handleTogglePin = async (note: NoteRow) => {
    try {
      await updateNote.mutateAsync({ id: note.id, pinned: !note.pinned });
      toast.success(note.pinned ? t("toastUnpinned") : t("toastPinned"));
    } catch {
      toast.error(t("toastPinFailed"));
    }
  };

  // Filter notes by search query (drawn notes have no text to search)
  const filteredNotes = useMemo(() => {
    const allNotes = (notes || []) as NoteRow[];
    if (!searchQuery.trim()) return allNotes;
    const query = searchQuery.toLowerCase();
    return allNotes.filter((n) => (n.content ?? "").toLowerCase().includes(query));
  }, [notes, searchQuery]);

  // Sort: pinned first, then by created_at descending
  const sortedNotes = useMemo(() => {
    return [...filteredNotes].sort((a, b) => {
      if ((a.pinned || false) !== (b.pinned || false)) return a.pinned ? -1 : 1;
      return new Date(b.created_at ?? 0).getTime() - new Date(a.created_at ?? 0).getTime();
    });
  }, [filteredNotes]);

  const pinnedCount = ((notes || []) as NoteRow[]).filter((n) => n.pinned).length;

  return (
    <TooltipProvider>
      <main id="main-content" className="min-h-page relative overflow-hidden">
        <div className="page-gradient" />

        <div className="relative z-10 p-4 md:p-8 max-w-6xl mx-auto safe-area-inset">
          <PageHeader
            icon={StickyNote}
            title={t("title")}
            backHref="/"
            className="mb-8"
            subtitle={
              <>
                {t("subtitleCount", { count: (notes || []).length })}
                {pinnedCount > 0 && (
                  <span className="text-primary"> · {t("subtitlePinned", { count: pinnedCount })}</span>
                )}
              </>
            }
            actions={
              <Button
                variant="default"
                size="sm"
                className="gap-2"
                onClick={() => setIsAdding(true)}
              >
                <Plus className="size-4" />
                {t("newButton")}
              </Button>
            }
          />

          {/* Search */}
          {!isLoading && !error && (notes || []).length > 0 && (
            <motion.div
              initial={{ opacity: 0, y: 10 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ delay: 0.05 }}
              className="mb-6"
            >
              <div className="relative">
                <Search className="absolute left-3 top-1/2 -translate-y-1/2 size-4 text-muted-foreground" />
                <Input
                  placeholder={t("searchPlaceholder")}
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  className="pl-10"
                />
                {searchQuery && (
                  <Button
                    variant="ghost"
                    size="icon"
                    className="absolute right-1 top-1/2 -translate-y-1/2 size-7"
                    onClick={() => setSearchQuery("")}
                    aria-label={tCommon("searchClear")}
                  >
                    <X className="size-3.5" />
                  </Button>
                )}
              </div>
              {searchQuery && (
                <p className="text-xs text-muted-foreground mt-2 px-1">
                  {t("searchResults", { count: filteredNotes.length, query: searchQuery })}
                </p>
              )}
            </motion.div>
          )}

          {/* The canvas editor, for a new drawn note or one being added to */}
          <AnimatePresence>
            {drawSession && (
              <motion.div
                initial={{ opacity: 0, y: -10, height: 0 }}
                animate={{ opacity: 1, y: 0, height: "auto" }}
                exit={{ opacity: 0, y: -10, height: 0 }}
                className="mb-6 overflow-hidden"
              >
                <Card className="p-4 ring-2 ring-primary/30">
                  <NoteEditor
                    initialStrokes={drawSession.initial}
                    paperColor={paperColor}
                    pinned={drawSession.pinned}
                    onSave={handleDrawSave}
                    onTogglePin={handleDrawTogglePin}
                    onCancel={() => setDrawSession(null)}
                  />
                </Card>
              </motion.div>
            )}
          </AnimatePresence>

          {/* New note input: write it, or switch to drawing it */}
          <AnimatePresence>
            {isAdding && !drawSession && (
              <motion.div
                initial={{ opacity: 0, y: -10, height: 0 }}
                animate={{ opacity: 1, y: 0, height: "auto" }}
                exit={{ opacity: 0, y: -10, height: 0 }}
                className="mb-6 overflow-hidden"
              >
                <Card className="p-4 ring-2 ring-primary/30">
                  <div className="flex items-center gap-2 mb-3" role="group" aria-label={t("modeLabel")}>
                    <Button variant="default" size="sm" className="gap-2" aria-pressed="true">
                      <Type className="size-4" />
                      {t("modeWrite")}
                    </Button>
                    <Button
                      variant="outline"
                      size="sm"
                      className="gap-2"
                      aria-pressed="false"
                      onClick={() => {
                        setIsAdding(false);
                        setNewContent("");
                        setNewAuthor("none");
                        setDrawSession({ noteId: null, initial: [], pinned: false });
                      }}
                    >
                      <PenLine className="size-4" />
                      {t("modeDraw")}
                    </Button>
                  </div>
                  <textarea
                    ref={newNoteRef}
                    value={newContent}
                    onChange={(e) => setNewContent(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                        e.preventDefault();
                        handleAdd();
                      }
                      if (e.key === "Escape") {
                        setIsAdding(false);
                        setNewContent("");
                        setNewAuthor("none");
                      }
                    }}
                    placeholder={t("writePlaceholder")}
                    className="w-full bg-transparent border-none outline-none text-sm resize-none min-h-[6rem]"
                    rows={4}
                    aria-label={t("newNoteAria")}
                  />
                  <div className="flex items-center justify-between mt-2 pt-2 border-t border-border/30">
                    <div className="flex items-center gap-2">
                      <span className="text-2xs text-muted-foreground hidden sm:block">
                        {t("saveHint")}
                      </span>
                      {people && people.length > 0 && (
                        <Select value={newAuthor} onValueChange={setNewAuthor}>
                          <SelectTrigger className="h-7 text-xs w-36 gap-1">
                            <SelectValue placeholder={t("authorLabel")} />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="none">{t("authorNone")}</SelectItem>
                            {people.map((p) => (
                              <SelectItem key={p.id} value={p.id}>
                                <span className="flex items-center gap-1.5">
                                  <span
                                    className="inline-block rounded-full shrink-0"
                                    style={{ width: 10, height: 10, backgroundColor: p.color }}
                                  />
                                  {p.name}
                                </span>
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      )}
                    </div>
                    <div className="flex items-center gap-2">
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => {
                          setIsAdding(false);
                          setNewContent("");
                          setNewAuthor("none");
                        }}
                      >
                        {tCommon("cancel")}
                      </Button>
                      <Button
                        variant="default"
                        size="sm"
                        onClick={handleAdd}
                        disabled={!newContent.trim() || createNote.isPending}
                      >
                        {createNote.isPending ? (
                          <Loader2 className="size-4 animate-spin mr-2" />
                        ) : (
                          <Check className="size-4 mr-2" />
                        )}
                        {tCommon("save")}
                      </Button>
                    </div>
                  </div>
                </Card>
              </motion.div>
            )}
          </AnimatePresence>

          {/* Content */}
          {error ? (
            <Card className="p-8">
              <ErrorState
                onRetry={refetch}
                message={t("errorMessage")}
              />
            </Card>
          ) : isLoading ? (
            <NotesSkeleton />
          ) : sortedNotes.length === 0 ? (
            <Card className="p-8">
              {searchQuery ? (
                <EmptyState
                  icon={Search}
                  title={t("emptySearchTitle")}
                  description={t("emptySearchDescription", { query: searchQuery })}
                  action={{
                    label: tCommon("searchClear"),
                    onClick: () => setSearchQuery(""),
                  }}
                />
              ) : (
                <EmptyState
                  icon={StickyNote}
                  title={t("emptyTitle")}
                  description={t("emptyDescription")}
                  action={{
                    label: t("emptyAction"),
                    onClick: () => setIsAdding(true),
                  }}
                />
              )}
            </Card>
          ) : (
            <motion.div
              initial={{ opacity: 0, y: 20 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ delay: 0.1 }}
              className="columns-1 sm:columns-2 lg:columns-3 gap-4"
            >
              <AnimatePresence mode="popLayout">
                {sortedNotes.map((note) => {
                  const isEditing = editingId === note.id;
                  const drawn = isDrawnNote(note);
                  const style = noteStyle(note.id);

                  return (
                    <div
                      key={note.id}
                      className="break-inside-avoid mb-4"
                      style={{ transform: isEditing ? undefined : `rotate(${style.rotateDeg}deg)` }}
                    >
                      <Card
                        className={`group relative border-transparent p-5 elev-md transition-shadow ${
                          note.pinned ? "ring-1 ring-primary/30" : ""
                        } ${isEditing ? "ring-2 ring-primary/40" : ""}`}
                        style={{
                          backgroundColor: isEditing
                            ? undefined
                            : drawn
                              ? paperColor
                              : style.tintVar,
                        }}
                      >
                        {/* Pin indicator */}
                        {note.pinned && !isEditing && (
                          <div className="absolute top-3 right-3">
                            <Pin className="size-3.5 text-primary/70 fill-primary/70" />
                          </div>
                        )}

                        {isEditing && !drawn ? (
                          /* Edit mode (typed notes) */
                          <div>
                            <textarea
                              ref={editRef}
                              value={editContent}
                              onChange={(e) => setEditContent(e.target.value)}
                              onKeyDown={(e) => {
                                if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                                  e.preventDefault();
                                  handleSaveEdit();
                                }
                                if (e.key === "Escape") {
                                  setEditingId(null);
                                  setEditContent("");
                                  setEditAuthor("none");
                                }
                              }}
                              className="w-full bg-transparent border-none outline-none text-sm resize-none min-h-[6rem]"
                              rows={4}
                              aria-label={t("editAria")}
                            />
                            <div className="flex items-center justify-between gap-2 mt-2 pt-2 border-t border-border/30">
                              {people && people.length > 0 && (
                                <Select value={editAuthor} onValueChange={setEditAuthor}>
                                  <SelectTrigger className="h-7 text-xs w-36 gap-1">
                                    <SelectValue placeholder={t("authorLabel")} />
                                  </SelectTrigger>
                                  <SelectContent>
                                    <SelectItem value="none">{t("authorNone")}</SelectItem>
                                    {people.map((p) => (
                                      <SelectItem key={p.id} value={p.id}>
                                        <span className="flex items-center gap-1.5">
                                          <span
                                            className="inline-block rounded-full shrink-0"
                                            style={{ width: 10, height: 10, backgroundColor: p.color }}
                                          />
                                          {p.name}
                                        </span>
                                      </SelectItem>
                                    ))}
                                  </SelectContent>
                                </Select>
                              )}
                              <div className="flex items-center gap-2 ml-auto">
                              <Button
                                variant="ghost"
                                size="sm"
                                onClick={() => {
                                  setEditingId(null);
                                  setEditContent("");
                                  setEditAuthor("none");
                                }}
                              >
                                <X className="size-3.5 mr-1" />
                                {tCommon("cancel")}
                              </Button>
                              <Button
                                variant="default"
                                size="sm"
                                onClick={handleSaveEdit}
                                disabled={!editContent.trim() || updateNote.isPending}
                              >
                                {updateNote.isPending ? (
                                  <Loader2 className="size-3.5 animate-spin mr-1" />
                                ) : (
                                  <Check className="size-3.5 mr-1" />
                                )}
                                {tCommon("save")}
                              </Button>
                              </div>
                            </div>
                          </div>
                        ) : (
                          /* View mode */
                          <>
                            {drawn ? (
                              <div className="mb-4 pr-6">
                                <NoteView
                                  strokes={drawnStrokesOf(note)}
                                  paperColor={paperColor}
                                  className="block h-auto w-full rounded-md"
                                />
                              </div>
                            ) : (
                              <p className="text-base leading-relaxed whitespace-pre-line mb-4 pr-6">
                                {note.content}
                              </p>
                            )}
                            <div className="flex items-center justify-between">
                              <div className="flex items-center gap-2 min-w-0">
                                {(() => {
                                  const author = note.person_id
                                    ? people?.find((p) => p.id === note.person_id)
                                    : undefined;
                                  return author ? (
                                    <span className="flex items-center gap-1 text-xs text-muted-foreground min-w-0">
                                      <span
                                        className="inline-block rounded-full shrink-0"
                                        style={{ width: 10, height: 10, backgroundColor: author.color }}
                                      />
                                      <span className="truncate">{author.name}</span>
                                    </span>
                                  ) : null;
                                })()}
                                <Tooltip>
                                  <TooltipTrigger asChild>
                                    <span className="text-xs text-muted-foreground tabular-nums">
                                      {note.created_at && formatDay(new Date(note.created_at), intlLocale, "dayMonthYear")}
                                    </span>
                                  </TooltipTrigger>
                                  <TooltipContent>
                                    <p>{note.created_at && format(new Date(note.created_at), "PPPp", { locale: dateLocale })}</p>
                                  </TooltipContent>
                                </Tooltip>
                              </div>

                              {/* Actions */}
                              <div className="flex items-center gap-0.5 opacity-60 sm:opacity-0 sm:group-hover:opacity-100 transition-opacity">
                                <Tooltip>
                                  <TooltipTrigger asChild>
                                    <Button
                                      variant="ghost"
                                      size="icon"
                                      className={`size-9 ${note.pinned ? "text-primary" : ""}`}
                                      onClick={() => handleTogglePin(note)}
                                      aria-label={note.pinned ? t("unpinAria") : t("pinAria")}
                                    >
                                      <Pin className={`size-4 ${note.pinned ? "fill-current" : ""}`} />
                                    </Button>
                                  </TooltipTrigger>
                                  <TooltipContent>{note.pinned ? t("unpinTooltip") : t("pinTooltip")}</TooltipContent>
                                </Tooltip>
                                <Tooltip>
                                  <TooltipTrigger asChild>
                                    <Button
                                      variant="ghost"
                                      size="icon"
                                      className="size-9"
                                      onClick={() => handleStartEdit(note)}
                                      aria-label={t("editAria")}
                                    >
                                      <Edit3 className="size-4" />
                                    </Button>
                                  </TooltipTrigger>
                                  <TooltipContent>{tCommon("edit")}</TooltipContent>
                                </Tooltip>
                                <Tooltip>
                                  <TooltipTrigger asChild>
                                    <Button
                                      variant="ghost"
                                      size="icon"
                                      className="size-9 text-destructive hover:text-destructive"
                                      onClick={() => setDeleteNoteId(note.id)}
                                      aria-label={t("deleteAria")}
                                    >
                                      <Trash2 className="size-4" />
                                    </Button>
                                  </TooltipTrigger>
                                  <TooltipContent>{tCommon("delete")}</TooltipContent>
                                </Tooltip>
                              </div>
                            </div>
                          </>
                        )}
                      </Card>
                    </div>
                  );
                })}
              </AnimatePresence>
            </motion.div>
          )}
        </div>

        {/* Mobile add FAB */}
        <FAB
          icon={Plus}
          onClick={() => setIsAdding(true)}
          ariaLabel={t("fabAria")}
          className="sm:hidden"
        />

        {/* Delete confirmation */}
        <AlertDialog open={!!deleteNoteId} onOpenChange={(open) => { if (!open) setDeleteNoteId(null); }}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>{t("deleteTitle")}</AlertDialogTitle>
              <AlertDialogDescription>
                {t("deleteDescription")}
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>{tCommon("cancel")}</AlertDialogCancel>
              <AlertDialogAction
                className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
                onClick={handleConfirmDelete}
                disabled={deleteNote.isPending}
              >
                {deleteNote.isPending ? (
                  <Loader2 className="size-4 animate-spin mr-2" />
                ) : null}
                {tCommon("delete")}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </main>
    </TooltipProvider>
  );
}
