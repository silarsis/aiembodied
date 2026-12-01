/**
 * The Systems section of the Terminal page: the 1Password vault the credentials live in, and the
 * outside systems (GitHub) characters can be given. The page only ever names an item and a
 * field; the credential itself is read by the terminal service and never shown here.
 */
import { useState } from 'react';
import type { TerminalConfig } from '../../../main/src/shared/terminal/bridge-types.js';
import type { TerminalRepo, TerminalSystem } from '../../../main/src/shared/terminal/types.js';

const SYSTEMS_CHANGED = 'Saved. The terminal restarts to use the new systems.';
const TOKEN_FOUND = '1Password token found in .env';
const TOKEN_MISSING = 'Add OP_SERVICE_ACCOUNT_TOKEN to .env and restart the app to use systems';

function uniqueName(base: string, taken: string[]): string {
  let name = base;
  for (let n = 2; taken.includes(name); n += 1) name = `${base}-${n}`;
  return name;
}

function repoMountPaths(config: TerminalConfig): string[] {
  return [
    ...config.places.map((place) => place.mountPath),
    ...config.systems.flatMap((system) => system.repos.map((repo) => repo.mountPath)),
  ];
}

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

function SystemCard({
  system,
  taken,
  disabled,
  onChange,
  onRemove,
}: {
  system: TerminalSystem;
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
        <label htmlFor={`system-item-${system.name}`}>1Password item</label>
        <input
          id={`system-item-${system.name}`}
          value={item}
          disabled={disabled}
          onChange={(event) => setItem(event.target.value)}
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
      <div className="modelsDialog__actions">
        <button type="button" disabled={disabled} onClick={onRemove}>
          {`Remove system ${system.name}`}
        </button>
      </div>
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
      {config.systems.map((system) => (
        <SystemCard
          key={`${system.name}:${system.item}:${system.field}`}
          system={system}
          taken={repoMountPaths(config)}
          disabled={disabled}
          onChange={(next) =>
            saveSystems(config.systems.map((one) => (one.name === system.name ? next : one)))
          }
          onRemove={() => saveSystems(config.systems.filter((one) => one.name !== system.name))}
        />
      ))}
      <div className="modelsDialog__actions">
        <button
          type="button"
          disabled={disabled}
          onClick={() =>
            saveSystems([
              ...config.systems,
              {
                name: uniqueName(
                  'github',
                  config.systems.map((system) => system.name),
                ),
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
      </div>
    </div>
  );
}
