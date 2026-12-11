import { FolderTree } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import {
  detailsOf,
  previewFolder,
  type Details,
  LANGUAGE_CODE,
  type DetailsDraft,
  type PreviewPart,
  type SourceKind,
} from '../lib/audiobooks';
import { settingsError } from '../lib/settings';
import { Input } from '../ui/input';
import { Textarea } from '../ui/textarea';
import { LANGUAGE_CODES } from '../lib/languageCodes';

const LANGUAGES = LANGUAGE_CODES;
const languageNames = new Intl.DisplayNames(['en'], { type: 'language' });
const languageName = (code: string) => {
  try {
    const name = languageNames.of(code);
    return name && name !== code ? name : '';
  } catch {
    return '';
  }
};

function Field({
  id,
  label,
  wide,
  children,
}: {
  id: string;
  label: string;
  wide?: boolean;
  children: ReactNode;
}) {
  return (
    <div className={`space-y-1 ${wide ? 'sm:col-span-2' : ''}`}>
      <label htmlFor={id} className="text-sm font-medium">
        {label}
      </label>
      {children}
    </div>
  );
}

/** The details Audiobookshelf files a book by; an empty author is marked, the book needs one. */
export function DetailsForm({
  id,
  draft,
  onChange,
  disabled,
}: {
  id: string;
  draft: DetailsDraft;
  onChange: (draft: DetailsDraft) => void;
  disabled?: boolean;
}) {
  const text = (key: keyof DetailsDraft) => ({
    id: `${id}-${key}`,
    value: draft[key],
    disabled,
    onChange: (event: { target: { value: string } }) =>
      onChange({ ...draft, [key]: event.target.value }),
  });
  const language = draft.language.trim();
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      <Field id={`${id}-title`} label="Title" wide>
        <Input {...text('title')} required aria-invalid={!draft.title.trim()} maxLength={300} />
      </Field>
      <Field id={`${id}-author`} label="Author">
        <Input {...text('author')} aria-invalid={!draft.author.trim()} maxLength={300} />
      </Field>
      <Field id={`${id}-narrator`} label="Narrator">
        <Input {...text('narrator')} maxLength={300} />
      </Field>
      <Field id={`${id}-series`} label="Series">
        <Input {...text('series')} maxLength={300} />
      </Field>
      <div className="grid grid-cols-2 gap-3">
        <Field id={`${id}-volume`} label="Volume">
          <Input {...text('volume')} inputMode="decimal" maxLength={16} />
        </Field>
        <Field id={`${id}-year`} label="Year">
          <Input {...text('year')} inputMode="numeric" maxLength={4} />
        </Field>
      </div>
      <Field id={`${id}-language`} label="Language">
        <Input
          {...text('language')}
          list={`${id}-languages`}
          placeholder="en, de, de-AT …"
          autoComplete="off"
          spellCheck={false}
          maxLength={12}
          aria-describedby={`${id}-language-name`}
          aria-invalid={Boolean(language) && !LANGUAGE_CODE.test(language)}
        />
        <datalist id={`${id}-languages`}>
          {LANGUAGES.map(code => (
            <option key={code} value={code}>
              {languageName(code)}
            </option>
          ))}
        </datalist>
        <p id={`${id}-language-name`} className="text-xs text-muted-foreground">
          {language ? languageName(language) || 'Language code' : 'Not set'}
        </p>
      </Field>
      <Field id={`${id}-description`} label="Description" wide>
        <Textarea {...text('description')} rows={4} maxLength={20000} />
      </Field>
    </div>
  );
}

/** The folder and file names the details make, asked of the server shortly after each change. */
export function FolderPreview({
  source,
  draft,
  parts,
  initial,
}: {
  source: SourceKind;
  draft: DetailsDraft;
  parts: PreviewPart[];
  initial?: { folder: string; files: string[] };
}) {
  const [preview, setPreview] = useState(initial);
  const [error, setError] = useState('');
  const key = JSON.stringify([source, draft, parts]);
  // Details the server would refuse are named here and not asked about.
  const { details, invalid } = ((): { details: Details | null; invalid: string } => {
    try {
      return { details: detailsOf(draft), invalid: '' };
    } catch (caught) {
      return { details: null, invalid: settingsError(caught) };
    }
  })();
  useEffect(() => {
    if (!details) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      previewFolder(source, details, parts, controller.signal)
        .then(value => {
          if (controller.signal.aborted) return;
          setPreview(value);
          setError('');
        })
        .catch(caught => {
          if (!controller.signal.aborted) setError(settingsError(caught));
        });
    }, 300);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
    // The key stands for every input.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  return (
    <div className="space-y-1">
      <p className="inline-flex items-center gap-1 text-sm font-medium">
        <FolderTree className="size-4" aria-hidden="true" /> Folder
      </p>
      {preview && (
        <pre className="overflow-x-auto rounded-md bg-muted p-2 text-xs whitespace-pre-wrap">
          {[`${preview.folder}/`, ...preview.files].join('\n  ')}
        </pre>
      )}
      {(invalid || error) && (
        <p role="alert" className="text-sm text-destructive">
          {invalid || error}
        </p>
      )}
    </div>
  );
}
