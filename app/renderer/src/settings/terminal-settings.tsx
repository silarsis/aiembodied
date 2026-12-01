/**
 * The Terminal page of the Models and servers pop-up: the terminal service, the folders (places)
 * the avatars can see, the outside systems they may use, each character's preset, a way to try a
 * command, and the recent commands.
 */
import { useState } from 'react';
import type {
  TerminalBridge,
  TerminalConfig,
  TerminalView,
} from '../../../main/src/shared/terminal/bridge-types.js';
import type {
  TerminalPlace,
  TerminalPreset,
  TerminalStatus,
} from '../../../main/src/shared/terminal/types.js';
import { TerminalSystems } from './terminal-systems.js';
import { useRecentCommands, useTerminalView } from './use-terminal-settings.js';

type PresetChoice = TerminalPreset | 'off';

const PRESET_CHOICES: { id: PresetChoice; label: string; about: string }[] = [
  { id: 'off', label: 'Off', about: 'No terminal.' },
  { id: 'look', label: 'Look only', about: 'Read-only commands: it can look, not change.' },
  {
    id: 'helper',
    label: 'Helper',
    about: 'Every built-in command; asks before deleting or pushing.',
  },
  { id: 'trusted', label: 'Trusted', about: 'Every built-in command; asks only before deleting.' },
];

const STATE_LABEL: Record<TerminalStatus['state'], string> = {
  off: 'Off',
  starting: 'Starting…',
  ready: 'Running',
  unavailable: 'Not available',
};
const STATE_DOT: Record<TerminalStatus['state'], string> = {
  off: 'is-off',
  starting: 'is-checking',
  ready: 'is-up',
  unavailable: 'is-down',
};

const PLACES_CHANGED = 'Saved. The terminal restarts to use the new places.';

/** A place's short name: the mount path as lowercase words, made unique among the places. */
function placeName(mountPath: string, taken: string[]): string {
  const base =
    mountPath
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'place';
  let name = base;
  for (let n = 2; taken.includes(name); n += 1) name = `${base}-${n}`;
  return name;
}

function PlaceRow({
  place,
  disabled,
  onChange,
  onRemove,
  onPickFolder,
}: {
  place: TerminalPlace;
  disabled: boolean;
  onChange(next: TerminalPlace): void;
  onRemove(): void;
  onPickFolder(): Promise<string | null>;
}) {
  const [mountPath, setMountPath] = useState(place.mountPath);
  const [hostPath, setHostPath] = useState(place.hostPath);
  const commit = (next: Partial<TerminalPlace>) => {
    const merged = { ...place, mountPath: mountPath.trim(), hostPath: hostPath.trim(), ...next };
    if (
      merged.mountPath !== place.mountPath ||
      merged.hostPath !== place.hostPath ||
      merged.readOnly !== place.readOnly
    )
      onChange(merged);
  };
  return (
    <div className="modelsDialog__server" role="group" aria-label={`Place ${place.name}`}>
      <input
        aria-label={`Mount path of ${place.name}`}
        value={mountPath}
        disabled={disabled}
        onChange={(event) => setMountPath(event.target.value)}
        onBlur={() => commit({})}
      />
      <input
        aria-label={`Folder of ${place.name}`}
        value={hostPath}
        disabled={disabled}
        onChange={(event) => setHostPath(event.target.value)}
        onBlur={() => commit({})}
      />
      <button
        type="button"
        disabled={disabled}
        onClick={() =>
          void onPickFolder().then((picked) => {
            if (!picked) return;
            setHostPath(picked);
            commit({ hostPath: picked });
          })
        }
      >
        Choose…
      </button>
      <select
        aria-label={`Access to ${place.name}`}
        value={place.readOnly ? 'read' : 'write'}
        disabled={disabled}
        onChange={(event) => commit({ readOnly: event.target.value === 'read' })}
      >
        <option value="read">Read</option>
        <option value="write">Write</option>
      </select>
      <button type="button" disabled={disabled} onClick={onRemove}>
        Remove
      </button>
    </div>
  );
}

function NewPlace({
  disabled,
  onAdd,
  onPickFolder,
}: {
  disabled: boolean;
  onAdd(draft: { mountPath: string; hostPath: string; readOnly: boolean }): void;
  onPickFolder(): Promise<string | null>;
}) {
  const [mountPath, setMountPath] = useState('');
  const [hostPath, setHostPath] = useState('');
  const [readOnly, setReadOnly] = useState(true);
  return (
    <div className="modelsDialog__server" role="group" aria-label="Add a place">
      <input
        aria-label="New place mount path"
        placeholder="/notes"
        value={mountPath}
        disabled={disabled}
        onChange={(event) => setMountPath(event.target.value)}
      />
      <input
        aria-label="New place folder"
        placeholder="Folder on this PC"
        value={hostPath}
        disabled={disabled}
        onChange={(event) => setHostPath(event.target.value)}
      />
      <button
        type="button"
        disabled={disabled}
        onClick={() => void onPickFolder().then((picked) => picked && setHostPath(picked))}
      >
        Choose…
      </button>
      <select
        aria-label="New place access"
        value={readOnly ? 'read' : 'write'}
        disabled={disabled}
        onChange={(event) => setReadOnly(event.target.value === 'read')}
      >
        <option value="read">Read</option>
        <option value="write">Write</option>
      </select>
      <button
        type="button"
        disabled={disabled || !mountPath.trim() || !hostPath.trim()}
        onClick={() => {
          onAdd({ mountPath: mountPath.trim(), hostPath: hostPath.trim(), readOnly });
          setMountPath('');
          setHostPath('');
        }}
      >
        Add a place
      </button>
    </div>
  );
}

function TryIt({ api, view, onRan }: { api: TerminalBridge; view: TerminalView; onRan(): void }) {
  const characters = view.config.characters;
  const [avatarId, setAvatarId] = useState('');
  const [command, setCommand] = useState('');
  const [result, setResult] = useState<{ text: string; ok: boolean } | null>(null);
  const [running, setRunning] = useState(false);
  const chosen = characters.some((entry) => entry.avatarId === avatarId)
    ? avatarId
    : (characters[0]?.avatarId ?? '');
  const nameOf = (id: string) => view.avatars.find((avatar) => avatar.id === id)?.name ?? id;
  const run = async () => {
    setRunning(true);
    try {
      setResult(await api.tryCommand(chosen, command));
    } catch (err) {
      setResult({
        text: err instanceof Error ? err.message : 'The command did not run.',
        ok: false,
      });
    } finally {
      setRunning(false);
      onRan();
    }
  };
  return (
    <div className="modelsDialog__list">
      <span className="modelsDialog__group">Try it</span>
      {characters.length ? (
        <>
          <div className="modelsDialog__fields">
            <label htmlFor="terminal-try-character">Character</label>
            <select
              id="terminal-try-character"
              value={chosen}
              onChange={(event) => setAvatarId(event.target.value)}
            >
              {characters.map((entry) => (
                <option key={entry.avatarId} value={entry.avatarId}>
                  {nameOf(entry.avatarId)}
                </option>
              ))}
            </select>
            <label htmlFor="terminal-try-command">Command</label>
            <input
              id="terminal-try-command"
              value={command}
              placeholder="ls /"
              onChange={(event) => setCommand(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && command.trim() && !running) void run();
              }}
            />
          </div>
          <div className="modelsDialog__actions">
            <button type="button" disabled={running || !command.trim()} onClick={() => void run()}>
              Run
            </button>
          </div>
          {result ? (
            <pre className={result.ok ? undefined : 'kiosk__error'} aria-label="Command output">
              {result.text}
            </pre>
          ) : null}
        </>
      ) : (
        <p className="kiosk__helper">Give a character a terminal first.</p>
      )}
    </div>
  );
}

export function TerminalSettings({ api }: { api: TerminalBridge }) {
  const { view, error, notice, busy, run } = useTerminalView(api);
  const { recent, error: recentError, refresh } = useRecentCommands(api);

  if (!view) {
    return error ? (
      <p role="alert" className="kiosk__error">
        {error}
      </p>
    ) : (
      <p className="kiosk__helper">Loading…</p>
    );
  }

  const { config, status } = view;
  const save = (next: TerminalConfig, done?: string) => void run(() => api.set(next), done);
  const savePlaces = (places: TerminalPlace[]) => {
    const names = new Set(places.map((place) => place.name));
    save(
      {
        ...config,
        places,
        characters: config.characters.map((character) => ({
          ...character,
          places: character.places.filter((name) => names.has(name)),
        })),
      },
      PLACES_CHANGED,
    );
  };
  const toggleSystem = (avatarId: string, name: string, granted: boolean) =>
    save({
      ...config,
      characters: config.characters.map((character) =>
        character.avatarId === avatarId
          ? {
              ...character,
              systems: granted
                ? [...character.systems, name]
                : character.systems.filter((own) => own !== name),
            }
          : character,
      ),
    });
  const choosePreset = (avatarId: string, choice: PresetChoice) => {
    const existing = config.characters.find((character) => character.avatarId === avatarId);
    if (choice === 'off') {
      save({
        ...config,
        characters: config.characters.filter((character) => character.avatarId !== avatarId),
      });
    } else if (existing) {
      save({
        ...config,
        characters: config.characters.map((character) =>
          character.avatarId === avatarId ? { ...character, preset: choice } : character,
        ),
      });
    } else {
      void run(async () => {
        const added = await api.addCharacter(avatarId);
        if (choice === 'helper') return added;
        return api.set({
          ...added.config,
          characters: added.config.characters.map((character) =>
            character.avatarId === avatarId ? { ...character, preset: choice } : character,
          ),
        });
      });
    }
  };
  const togglePlace = (avatarId: string, name: string, visible: boolean) =>
    save({
      ...config,
      characters: config.characters.map((character) =>
        character.avatarId === avatarId
          ? {
              ...character,
              places: visible
                ? [...character.places, name]
                : character.places.filter((own) => own !== name),
            }
          : character,
      ),
    });

  return (
    <section className="modelsDialog__page" aria-labelledby="terminal-title">
      <div className="modelsDialog__heading">
        <span className="modelsDialog__group">Setup</span>
        <h3 id="terminal-title">Terminal</h3>
        <p className="kiosk__helper">
          A virtual terminal where characters read and write their own files. It runs no programs
          from this PC, and reaches the network only for systems you give a character below.
        </p>
      </div>
      {error ? (
        <p role="alert" className="kiosk__error">
          {error}
        </p>
      ) : null}
      {notice ? (
        <p role="status" className="kiosk__info">
          {notice}
        </p>
      ) : null}

      <div className="modelsDialog__list">
        <span className="modelsDialog__group">Service</span>
        <div className="modelsDialog__actions">
          <label>
            <input
              type="checkbox"
              checked={config.enabled}
              disabled={busy}
              onChange={(event) => save({ ...config, enabled: event.target.checked })}
            />{' '}
            Use the terminal
          </label>
          <span
            className={`modelsDialog__dot ${STATE_DOT[status.state]}`}
            role="img"
            aria-label={STATE_LABEL[status.state]}
          />
          <span className="modelsDialog__state">
            {STATE_LABEL[status.state]}
            {status.reason ? ` · ${status.reason}` : ''}
          </span>
          <button
            type="button"
            disabled={busy || status.state === 'off'}
            onClick={() => void run(() => api.restart())}
          >
            Restart
          </button>
        </div>
        {status.logFile ? <p className="kiosk__helper">Log: {status.logFile}</p> : null}
      </div>

      <div className="modelsDialog__list">
        <span className="modelsDialog__group">Places</span>
        <p className="kiosk__helper">
          Folders on this PC that characters can see. Saving a change restarts the terminal.
        </p>
        {config.places.map((place) => (
          <PlaceRow
            key={`${place.name}:${place.mountPath}:${place.hostPath}:${place.readOnly}`}
            place={place}
            disabled={busy}
            onPickFolder={api.pickFolder}
            onChange={(next) =>
              savePlaces(config.places.map((entry) => (entry.name === place.name ? next : entry)))
            }
            onRemove={() => savePlaces(config.places.filter((entry) => entry.name !== place.name))}
          />
        ))}
        <NewPlace
          disabled={busy}
          onPickFolder={api.pickFolder}
          onAdd={(draft) =>
            savePlaces([
              ...config.places,
              {
                ...draft,
                name: placeName(
                  draft.mountPath,
                  config.places.map((place) => place.name),
                ),
              },
            ])
          }
        />
      </div>

      <TerminalSystems config={config} vaultToken={view.vaultToken} disabled={busy} onSave={save} />

      <div className="modelsDialog__list">
        <span className="modelsDialog__group">Characters</span>
        {view.avatars.map((avatar) => {
          const entry = config.characters.find((character) => character.avatarId === avatar.id);
          const choice: PresetChoice = entry?.preset ?? 'off';
          return (
            <div
              key={avatar.id}
              className="modelsDialog__add"
              role="group"
              aria-label={`${avatar.name} terminal`}
            >
              <div className="modelsDialog__fields">
                <label htmlFor={`terminal-preset-${avatar.id}`}>{avatar.name}</label>
                <select
                  id={`terminal-preset-${avatar.id}`}
                  value={choice}
                  disabled={busy}
                  onChange={(event) =>
                    choosePreset(
                      avatar.id,
                      PRESET_CHOICES.find((preset) => preset.id === event.target.value)?.id ??
                        'off',
                    )
                  }
                >
                  {PRESET_CHOICES.map((preset) => (
                    <option key={preset.id} value={preset.id}>
                      {preset.label}
                    </option>
                  ))}
                </select>
              </div>
              <p className="kiosk__helper">
                {PRESET_CHOICES.find((preset) => preset.id === choice)?.about}
              </p>
              {entry ? (
                <div className="modelsDialog__actions">
                  <span>Can see:</span>
                  {config.places.map((place) => (
                    <label key={place.name}>
                      <input
                        type="checkbox"
                        checked={entry.places.includes(place.name)}
                        disabled={busy}
                        aria-label={`${avatar.name} sees ${place.name}`}
                        onChange={(event) =>
                          togglePlace(avatar.id, place.name, event.target.checked)
                        }
                      />{' '}
                      {place.name}
                    </label>
                  ))}
                </div>
              ) : null}
              {entry && config.systems.length ? (
                <div className="modelsDialog__actions">
                  <span>Systems:</span>
                  {config.systems.map((system) => (
                    <label key={system.name}>
                      <input
                        type="checkbox"
                        checked={entry.systems.includes(system.name)}
                        disabled={busy}
                        aria-label={`${avatar.name} uses ${system.name}`}
                        onChange={(event) =>
                          toggleSystem(avatar.id, system.name, event.target.checked)
                        }
                      />{' '}
                      {system.name}
                    </label>
                  ))}
                </div>
              ) : null}
            </div>
          );
        })}
      </div>

      <TryIt api={api} view={view} onRan={() => void refresh()} />

      <div className="modelsDialog__list">
        <span className="modelsDialog__group">Recent commands</span>
        {recentError ? <p className="kiosk__error">{recentError}</p> : null}
        {recent.length ? (
          recent.map((line, index) => (
            <div key={`${line.at}-${index}`} className="modelsDialog__server">
              <small>{new Date(line.at).toLocaleTimeString()}</small>
              <b>
                {view.avatars.find((avatar) => avatar.id === line.avatarId)?.name ?? line.avatarId}
              </b>
              <code>{line.command}</code>
              <span className="modelsDialog__state">{line.commandOutcome}</span>
            </div>
          ))
        ) : (
          <p className="kiosk__helper">Nothing has run yet.</p>
        )}
      </div>
    </section>
  );
}
