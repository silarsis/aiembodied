/**
 * The Systems section of the Terminal page: the 1Password vault the credentials live in, and the
 * outside systems (GitHub, Google Drive, Gmail, Discord) characters can be given. The page only ever names an item and a
 * field; the credential itself is read by the terminal service and never shown here.
 */
import { useState } from 'react';
import type { TerminalConfig } from '../../../main/src/shared/terminal/bridge-types.js';
import type {
  TerminalDiscordSystem,
  TerminalGdriveSystem,
  TerminalGithubSystem,
  TerminalGmailSystem,
  TerminalRepo,
  TerminalSystem,
} from '../../../main/src/shared/terminal/types.js';

const SYSTEMS_CHANGED = 'Saved. The terminal restarts to use the new systems.';
const TOKEN_FOUND = '1Password token found in .env';
const TOKEN_MISSING = 'Add OP_SERVICE_ACCOUNT_TOKEN to .env and restart the app to use systems';

function uniqueName(base: string, taken: string[]): string {
  let name = base;
  for (let n = 2; taken.includes(name); n += 1) name = `${base}-${n}`;
  return name;
}

function systemMountPaths(system: TerminalSystem): string[] {
  return system.kind === 'github' ? system.repos.map((repo) => repo.mountPath) : [system.mountPath];
}

function takenMountPaths(config: TerminalConfig): string[] {
  return [
    ...config.places.map((place) => place.mountPath),
    ...config.systems.flatMap(systemMountPaths),
  ];
}

const FOLDER_ID_PATTERN = /^[A-Za-z0-9_-]+$/;

function NewRepo({
  disabled,
  taken,
  onAdd,
}: {
  disabled: boolean;
  taken: string[];
  onAdd(repo: TerminalRepo): void;
}) {
  const [owner, setOwner] = useState('');
  const [repo, setRepo] = useState('');
  const [ref, setRef] = useState('');
  const [mountPath, setMountPath] = useState('');
  const mount = mountPath.trim() || `/repos/${repo.trim()}`;
  const clash = taken.includes(mount);
  return (
    <div className="modelsDialog__server" role="group" aria-label="Add a repository">
      <input
        aria-label="New repository owner"
        placeholder="Owner"
        value={owner}
        disabled={disabled}
        onChange={(event) => setOwner(event.target.value)}
      />
      <input
        aria-label="New repository name"
        placeholder="Repository"
        value={repo}
        disabled={disabled}
        onChange={(event) => setRepo(event.target.value)}
      />
      <input
        aria-label="New repository ref"
        placeholder="Branch (optional)"
        value={ref}
        disabled={disabled}
        onChange={(event) => setRef(event.target.value)}
      />
      <input
        aria-label="New repository mount path"
        placeholder={`/repos/${repo.trim() || 'name'}`}
        value={mountPath}
        disabled={disabled}
        onChange={(event) => setMountPath(event.target.value)}
      />
      <button
        type="button"
        disabled={disabled || !owner.trim() || !repo.trim() || clash}
        title={clash ? `${mount} is already used by a place or repository` : undefined}
        onClick={() => {
          onAdd({
            owner: owner.trim(),
            repo: repo.trim(),
            ...(ref.trim() ? { ref: ref.trim() } : {}),
            mountPath: mount,
          });
          setOwner('');
          setRepo('');
          setRef('');
          setMountPath('');
        }}
      >
        Add repo
      </button>
    </div>
  );
}

function ItemField({
  system,
  disabled,
  value,
  onChange,
  onBlur,
}: {
  system: TerminalSystem;
  disabled: boolean;
  value: string;
  onChange(next: string): void;
  onBlur(): void;
}) {
  return (
    <>
      <label htmlFor={`system-item-${system.name}`}>1Password item</label>
      <input
        id={`system-item-${system.name}`}
        value={value}
        disabled={disabled}
        onChange={(event) => onChange(event.target.value)}
        onBlur={onBlur}
      />
    </>
  );
}

function RemoveButton({
  name,
  disabled,
  onRemove,
}: {
  name: string;
  disabled: boolean;
  onRemove(): void;
}) {
  return (
    <div className="modelsDialog__actions">
      <button type="button" disabled={disabled} onClick={onRemove}>
        {`Remove system ${name}`}
      </button>
    </div>
  );
}

function GithubCard({
  system,
  taken,
  disabled,
  onChange,
  onRemove,
}: {
  system: TerminalGithubSystem;
  taken: string[];
  disabled: boolean;
  onChange(next: TerminalSystem): void;
  onRemove(): void;
}) {
  const [item, setItem] = useState(system.item);
  const [field, setField] = useState(system.field);
  const commit = () => {
    const next = { ...system, item: item.trim(), field: field.trim() };
    if (next.item && next.field && (next.item !== system.item || next.field !== system.field))
      onChange(next);
  };
  return (
    <div className="modelsDialog__add" role="group" aria-label={`System ${system.name}`}>
      <div className="modelsDialog__fields">
        <ItemField
          system={system}
          disabled={disabled}
          value={item}
          onChange={setItem}
          onBlur={commit}
        />
        <label htmlFor={`system-field-${system.name}`}>Field</label>
        <input
          id={`system-field-${system.name}`}
          value={field}
          disabled={disabled}
          onChange={(event) => setField(event.target.value)}
          onBlur={commit}
        />
      </div>
      <span className="modelsDialog__group">{`GitHub repositories of ${system.name}`}</span>
      {system.repos.map((repo) => (
        <div
          key={repo.mountPath}
          className="modelsDialog__server"
          role="group"
          aria-label={`Repository ${repo.owner}/${repo.repo}`}
        >
          <b>{`${repo.owner}/${repo.repo}`}</b>
          <span>{repo.ref ?? 'default branch'}</span>
          <code>{repo.mountPath}</code>
          <button
            type="button"
            disabled={disabled}
            aria-label={`Remove repository ${repo.owner}/${repo.repo}`}
            onClick={() =>
              onChange({
                ...system,
                repos: system.repos.filter((one) => one.mountPath !== repo.mountPath),
              })
            }
          >
            Remove repo
          </button>
        </div>
      ))}
      <NewRepo
        disabled={disabled}
        taken={taken}
        onAdd={(repo) => onChange({ ...system, repos: [...system.repos, repo] })}
      />
      <RemoveButton name={system.name} disabled={disabled} onRemove={onRemove} />
    </div>
  );
}

/** The card of a Google system: a Drive also has an optional folder to use as its root. */
function GoogleCard({
  system,
  taken,
  disabled,
  onChange,
  onRemove,
}: {
  system: TerminalGdriveSystem | TerminalGmailSystem;
  /** The mount paths other than this system's own. */
  taken: string[];
  disabled: boolean;
  onChange(next: TerminalSystem): void;
  onRemove(): void;
}) {
  const [item, setItem] = useState(system.item);
  const [mountPath, setMountPath] = useState(system.mountPath);
  const [folderId, setFolderId] = useState(system.kind === 'gdrive' ? (system.folderId ?? '') : '');
  const mount = mountPath.trim();
  const folder = system.kind === 'gdrive' ? folderId.trim() : '';
  const problem = !mount.startsWith('/')
    ? 'The mount path starts with /'
    : taken.includes(mount)
      ? `${mount} is already used by a place or repository`
      : folder && !FOLDER_ID_PATTERN.test(folder)
        ? 'A folder id has only letters, digits, - and _'
        : undefined;
  const commit = () => {
    if (problem || !item.trim()) return;
    if (
      item.trim() === system.item &&
      mount === system.mountPath &&
      folder === (system.kind === 'gdrive' ? (system.folderId ?? '') : '')
    )
      return;
    onChange(
      system.kind === 'gdrive'
        ? {
            name: system.name,
            kind: 'gdrive',
            item: item.trim(),
            mountPath: mount,
            ...(folder ? { folderId: folder } : {}),
          }
        : { name: system.name, kind: 'gmail', item: item.trim(), mountPath: mount },
    );
  };
  return (
    <div className="modelsDialog__add" role="group" aria-label={`System ${system.name}`}>
      <div className="modelsDialog__fields">
        <ItemField
          system={system}
          disabled={disabled}
          value={item}
          onChange={setItem}
          onBlur={commit}
        />
        <label htmlFor={`system-mount-${system.name}`}>Mount path</label>
        <input
          id={`system-mount-${system.name}`}
          value={mountPath}
          disabled={disabled}
          onChange={(event) => setMountPath(event.target.value)}
          onBlur={commit}
        />
        {system.kind === 'gdrive' ? (
          <>
            <label htmlFor={`system-folder-${system.name}`}>Folder id (optional)</label>
            <input
              id={`system-folder-${system.name}`}
              value={folderId}
              disabled={disabled}
              onChange={(event) => setFolderId(event.target.value)}
              onBlur={commit}
            />
          </>
        ) : null}
      </div>
      {problem ? (
        <p className="kiosk__error" role="alert">
          {problem}
        </p>
      ) : null}
      <RemoveButton name={system.name} disabled={disabled} onRemove={onRemove} />
    </div>
  );
}

/** The card of a Discord system: the bot token's item and field, and where the servers show up. */
function DiscordCard({
  system,
  taken,
  disabled,
  onChange,
  onRemove,
}: {
  system: TerminalDiscordSystem;
  /** The mount paths other than this system's own. */
  taken: string[];
  disabled: boolean;
  onChange(next: TerminalSystem): void;
  onRemove(): void;
}) {
  const [item, setItem] = useState(system.item);
  const [field, setField] = useState(system.field);
  const [mountPath, setMountPath] = useState(system.mountPath);
  const mount = mountPath.trim();
  const problem = !mount.startsWith('/')
    ? 'The mount path starts with /'
    : taken.includes(mount)
      ? `${mount} is already used by a place or repository`
      : undefined;
  const commit = () => {
    const next = { ...system, item: item.trim(), field: field.trim(), mountPath: mount };
    if (problem || !next.item || !next.field) return;
    if (
      next.item !== system.item ||
      next.field !== system.field ||
      next.mountPath !== system.mountPath
    )
      onChange(next);
  };
  return (
    <div className="modelsDialog__add" role="group" aria-label={`System ${system.name}`}>
      <div className="modelsDialog__fields">
        <ItemField
          system={system}
          disabled={disabled}
          value={item}
          onChange={setItem}
          onBlur={commit}
        />
        <label htmlFor={`system-field-${system.name}`}>Field</label>
        <input
          id={`system-field-${system.name}`}
          value={field}
          disabled={disabled}
          onChange={(event) => setField(event.target.value)}
          onBlur={commit}
        />
        <label htmlFor={`system-mount-${system.name}`}>Mount path</label>
        <input
          id={`system-mount-${system.name}`}
          value={mountPath}
          disabled={disabled}
          onChange={(event) => setMountPath(event.target.value)}
          onBlur={commit}
        />
      </div>
      {problem ? (
        <p className="kiosk__error" role="alert">
          {problem}
        </p>
      ) : null}
      <RemoveButton name={system.name} disabled={disabled} onRemove={onRemove} />
    </div>
  );
}

export function TerminalSystems({
  config,
  vaultToken,
  disabled,
  onSave,
}: {
  config: TerminalConfig;
  vaultToken: boolean;
  disabled: boolean;
  onSave(next: TerminalConfig, done: string): void;
}) {
  const [vault, setVault] = useState(config.vault);
  const saveSystems = (systems: TerminalSystem[]) => {
    const names = new Set(systems.map((system) => system.name));
    onSave(
      {
        ...config,
        systems,
        characters: config.characters.map((character) => ({
          ...character,
          systems: character.systems.filter((name) => names.has(name)),
        })),
      },
      SYSTEMS_CHANGED,
    );
  };
  const systemNames = config.systems.map((system) => system.name);
  const commitVault = () => {
    const next = vault.trim();
    if (next && next !== config.vault) onSave({ ...config, vault: next }, SYSTEMS_CHANGED);
  };
  return (
    <div className="modelsDialog__list">
      <span className="modelsDialog__group">Systems</span>
      <p className="kiosk__helper">
        Outside systems a character can use, with credentials read from a 1Password vault. The
        terminal reads them itself; characters never see them. Saving a change restarts the
        terminal.
      </p>
      <div className="modelsDialog__fields">
        <label htmlFor="terminal-vault">Vault</label>
        <input
          id="terminal-vault"
          value={vault}
          disabled={disabled}
          onChange={(event) => setVault(event.target.value)}
          onBlur={commitVault}
        />
      </div>
      <p className={vaultToken ? 'kiosk__helper' : 'kiosk__error'} role="status">
        {vaultToken ? TOKEN_FOUND : TOKEN_MISSING}
      </p>
      {config.systems.map((system) => {
        const props = {
          disabled,
          onChange: (next: TerminalSystem) =>
            saveSystems(config.systems.map((one) => (one.name === system.name ? next : one))),
          onRemove: () => saveSystems(config.systems.filter((one) => one.name !== system.name)),
        };
        return system.kind === 'github' ? (
          <GithubCard
            key={`${system.name}:${system.item}:${system.field}`}
            system={system}
            taken={takenMountPaths(config)}
            {...props}
          />
        ) : system.kind === 'discord' ? (
          <DiscordCard
            key={`${system.name}:${system.item}:${system.field}:${system.mountPath}`}
            system={system}
            taken={takenMountPaths(config).filter((one) => one !== system.mountPath)}
            {...props}
          />
        ) : (
          <GoogleCard
            key={`${system.name}:${system.item}:${system.mountPath}:${system.kind === 'gdrive' ? (system.folderId ?? '') : ''}`}
            system={system}
            taken={takenMountPaths(config).filter((one) => one !== system.mountPath)}
            {...props}
          />
        );
      })}
      <div className="modelsDialog__actions">
        <button
          type="button"
          disabled={disabled}
          onClick={() =>
            saveSystems([
              ...config.systems,
              {
                name: uniqueName('github', systemNames),
                kind: 'github',
                item: 'GitHub',
                field: 'credential',
                repos: [],
              },
            ])
          }
        >
          Add GitHub
        </button>
        <button
          type="button"
          disabled={disabled}
          onClick={() =>
            saveSystems([
              ...config.systems,
              {
                name: uniqueName('gdrive', systemNames),
                kind: 'gdrive',
                item: 'Google Drive Pippina',
                mountPath: '/drive',
              },
            ])
          }
        >
          Add Google Drive
        </button>
        <button
          type="button"
          disabled={disabled}
          onClick={() =>
            saveSystems([
              ...config.systems,
              {
                name: uniqueName('gmail', systemNames),
                kind: 'gmail',
                item: 'Gmail Pippina',
                mountPath: '/mail',
              },
            ])
          }
        >
          Add Gmail
        </button>
        <button
          type="button"
          disabled={disabled}
          onClick={() =>
            saveSystems([
              ...config.systems,
              {
                name: uniqueName('discord', systemNames),
                kind: 'discord',
                item: 'Pippina Discord Token',
                field: 'credential',
                mountPath: '/discord',
              },
            ])
          }
        >
          Add Discord
        </button>
      </div>
    </div>
  );
}
