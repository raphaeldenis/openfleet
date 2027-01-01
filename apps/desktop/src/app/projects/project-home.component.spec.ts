import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter, Router } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import { screen, waitFor, within } from '@testing-library/angular/zoneless';
import userEvent from '@testing-library/user-event';
import type { Page, Project } from '@openfleet/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FleetApiService } from '../core/fleet-api.service';
import { FleetEventsService } from '../core/fleet-events.service';
import { fakeFleetEvents } from '../testing/fleet-events.testing';
import { ProjectHomeComponent } from './project-home.component';

const FLEET: Project = { id: 'p-fleet', name: 'Fleet', docsFolderPath: '/work/fleet-docs' };
const ARMADA: Project = { id: 'p-armada', name: 'Armada', docsFolderPath: null };
const LAST_VISITED_KEY = 'openfleet.project-home.last-visited';

const pageOf = <T>(items: T[]): Page<T> => ({ items, total: items.length, limit: 200, offset: 0 });

interface ApiOverrides {
  projects?: Project[];
  listProjects?: () => Promise<Page<Project>>;
  noteTotals?: Record<string, number>;
  listNotes?: (projectId: string) => Promise<Page<unknown>>;
  listDataStores?: (projectId: string) => Promise<Page<unknown>>;
  listHandoffs?: (projectId: string) => Promise<Page<unknown>>;
  listNotesInFolder?: (projectId: string, folder: string) => Promise<Page<unknown>>;
}

const notesStoredAs = ({ files = 0, inAppOnly = 0 }) =>
  pageOf([...Array.from({ length: files }, () => ({ fileBacked: true })), ...Array.from({ length: inAppOnly }, () => ({ fileBacked: false }))]);

function fakeApi(overrides: ApiOverrides = {}) {
  const projects = overrides.projects ?? [FLEET, ARMADA];
  return {
    listProjects: vi.fn(overrides.listProjects ?? (() => Promise.resolve(pageOf(projects)))),
    listNotes: vi.fn(overrides.listNotes ?? ((projectId: string) => Promise.resolve({ items: [], total: overrides.noteTotals?.[projectId] ?? 12, limit: 1, offset: 0 }))),
    listDataStores: vi.fn(overrides.listDataStores ?? (() => Promise.resolve(pageOf([{}, {}, {}])))),
    listHandoffs: vi.fn(overrides.listHandoffs ?? (() => Promise.resolve({ items: [], total: 5, limit: 200, offset: 0 }))),
    listNotesInFolder: vi.fn(overrides.listNotesInFolder ?? (() => Promise.resolve(notesStoredAs({})))),
    listWorktrees: vi.fn((_projectId: string) => Promise.resolve({ items: [] as unknown[], total: 0 })),
    updateProject: vi.fn(),
    createProject: vi.fn(),
  };
}

const manager = (overrides: Record<string, unknown> = {}) => ({ id: 'm1', name: 'Capitaine', emoji: '🧭', role: 'manager', state: 'idle', projectId: FLEET.id, ...overrides });
const worker = (overrides: Record<string, unknown> = {}) => ({ id: 's1', name: 'Gimli', emoji: '⛏️', state: 'generating', projectId: FLEET.id, parentId: 'm1', ...overrides });

@Component({ template: 'elsewhere' })
class ElsewhereStub {}

async function openAt(url: string, { api = fakeApi(), sessions = [] as unknown[], managers = [] as unknown[] } = {}) {
  TestBed.configureTestingModule({
    providers: [
      provideRouter([
        { path: 'project', component: ProjectHomeComponent },
        { path: 'project/:id', component: ProjectHomeComponent },
        { path: '**', component: ElsewhereStub },
      ]),
      { provide: FleetApiService, useValue: api },
      { provide: FleetEventsService, useValue: fakeFleetEvents({ sessions: signal(sessions), managers: signal(managers) }) },
    ],
  });
  const harness = await RouterTestingHarness.create();
  await harness.navigateByUrl(url);
  return { api, harness, router: TestBed.inject(Router) };
}

const switcherButton = () => screen.getByRole('button', { name: 'Switch project' });
const openSwitcher = () => userEvent.click(switcherButton());
const chooseProject = async (name: string) => {
  await openSwitcher();
  await userEvent.click(screen.getByRole('option', { name }));
};
const countOf = (label: string) => within(screen.getByRole('group', { name: 'Counts' })).getByRole('link', { name: new RegExp(`^${label}`) });

beforeEach(() => {
  const storage = new Map<string, string>();
  vi.stubGlobal('localStorage', { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => void storage.set(key, value) });
});

afterEach(() => vi.unstubAllGlobals());

describe('the project home page', () => {
  describe('loading the projects', () => {
    it('user sees a loading message until the projects arrive', async () => {
      const never = () => new Promise<Page<Project>>(() => undefined);

      await openAt('/project', { api: fakeApi({ listProjects: never }) });

      expect(screen.getByRole('status', { name: 'Loading projects' })).toBeInTheDocument();
    });

    it('user is told the projects could not load and retries from the page', async () => {
      const listProjects = vi.fn().mockRejectedValueOnce(new Error('down')).mockResolvedValue(pageOf([FLEET]));
      await openAt('/project/p-fleet', { api: fakeApi({ listProjects }) });

      expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't load your projects.");
      await userEvent.click(screen.getByRole('button', { name: 'Retry' }));

      expect(await screen.findByRole('heading', { level: 1, name: 'Fleet' })).toBeInTheDocument();
    });
  });

  describe('when there is no project', () => {
    it('user sees an empty state that offers to create a project', async () => {
      await openAt('/project', { api: fakeApi({ projects: [] }) });

      expect(await screen.findByRole('heading', { level: 1, name: 'No project yet' })).toBeInTheDocument();
      expect(screen.getByText('A project groups sessions, notes, tables and handoffs under one docs folder.')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Create a project' })).toBeInTheDocument();
    });

    it('user creates the first project and lands on its home', async () => {
      const api = fakeApi({ projects: [] });
      api.createProject.mockImplementation(() => {
        api.listProjects.mockResolvedValue(pageOf([FLEET]));
        return Promise.resolve(FLEET);
      });
      const { router }= await openAt('/project', { api });
      await userEvent.click(await screen.findByRole('button', { name: 'Create a project' }));

      await userEvent.type(screen.getByRole('textbox', { name: 'Name' }), 'Fleet');
      await userEvent.click(screen.getByTestId('project-save'));

      await waitFor(() => expect(router.url).toBe('/project/p-fleet'));
      expect(await screen.findByRole('heading', { level: 1, name: 'Fleet' })).toBeInTheDocument();
    });
  });

  describe('choosing the project from /project', () => {
    it('lands on the first project when none was visited', async () => {
      const { router } = await openAt('/project');

      await waitFor(() => expect(router.url).toBe('/project/p-fleet'));
    });

    it('lands on the project the user visited last', async () => {
      localStorage.setItem(LAST_VISITED_KEY, ARMADA.id);

      const { router } = await openAt('/project');

      await waitFor(() => expect(router.url).toBe('/project/p-armada'));
    });

    it('ignores a last visited project that no longer exists', async () => {
      localStorage.setItem(LAST_VISITED_KEY, 'gone');

      const { router } = await openAt('/project');

      await waitFor(() => expect(router.url).toBe('/project/p-fleet'));
    });

    it('remembers the project the user opened', async () => {
      await openAt('/project/p-armada');
      await screen.findByRole('heading', { level: 1, name: 'Armada' });

      expect(localStorage.getItem(LAST_VISITED_KEY)).toBe('p-armada');
    });
  });

  describe('the header and the project switcher', () => {
    it('user sees the project name as the page heading', async () => {
      await openAt('/project/p-fleet');

      expect(await screen.findByRole('heading', { level: 1, name: 'Fleet' })).toBeInTheDocument();
    });

    it('user is told which project of the address was deleted or never existed', async () => {
      await openAt('/project/ghost');

      expect(await screen.findByRole('alert')).toHaveTextContent('“ghost” was deleted or never existed on this daemon.');
    });

    it('user opens the first project from the not found page', async () => {
      await openAt('/project/ghost');

      const link = await screen.findByRole('link', { name: 'Open Fleet' });

      expect(link).toHaveAttribute('href', '/project/p-fleet');
    });

    it('user sees no switcher when there is a single project', async () => {
      await openAt('/project/p-fleet', { api: fakeApi({ projects: [FLEET] }) });
      await screen.findByRole('heading', { level: 1, name: 'Fleet' });

      expect(screen.queryByRole('button', { name: 'Switch project' })).toBeNull();
    });

    it('user sees the current project in the switcher and every project in its menu', async () => {
      await openAt('/project/p-fleet');
      await screen.findByRole('heading', { level: 1, name: 'Fleet' });

      expect(switcherButton()).toHaveTextContent('Project');
      expect(switcherButton()).toHaveTextContent('Fleet');
      await openSwitcher();

      expect(screen.getByRole('option', { name: 'Fleet' })).toHaveAttribute('aria-selected', 'true');
      expect(screen.getByRole('option', { name: 'Armada' })).toHaveAttribute('aria-selected', 'false');
    });

    it('user closes the switcher menu with Escape and the focus returns to the switcher', async () => {
      await openAt('/project/p-fleet');
      await screen.findByRole('heading', { level: 1, name: 'Fleet' });
      await openSwitcher();

      await userEvent.keyboard('{Escape}');

      expect(screen.queryByRole('option', { name: 'Armada' })).toBeNull();
      expect(switcherButton()).toHaveFocus();
    });

    it('user switches project and sees the other project page', async () => {
      const { router } = await openAt('/project/p-fleet');
      await screen.findByRole('heading', { level: 1, name: 'Fleet' });

      await chooseProject('Armada');

      await waitFor(() => expect(router.url).toBe('/project/p-armada'));
      expect(await screen.findByRole('heading', { level: 1, name: 'Armada' })).toBeInTheDocument();
      expect(switcherButton()).toHaveTextContent('Armada');
    });

    it('user sees the counts of the project switched to, not of the previous one', async () => {
      const api = fakeApi({ noteTotals: { 'p-fleet': 12, 'p-armada': 3 } });
      await openAt('/project/p-fleet', { api });
      await waitFor(() => expect(countOf('Notes')).toHaveTextContent('12'));

      await chooseProject('Armada');

      await waitFor(() => expect(countOf('Notes')).toHaveTextContent('3'));
    });
  });

  describe('the docs folder card', () => {
    it('user sees the docs folder path', async () => {
      await openAt('/project/p-fleet');

      const card = await screen.findByRole('region', { name: 'Docs folder' });

      expect(within(card).getByText('/work/fleet-docs')).toBeInTheDocument();
    });

    it('user sees that a project has no docs folder', async () => {
      await openAt('/project/p-armada');

      const card = await screen.findByRole('region', { name: 'Docs folder' });

      expect(within(card).getByText('No docs folder')).toBeInTheDocument();
    });

    it('user changes the docs folder and sees the new path', async () => {
      const api = fakeApi();
      api.updateProject.mockResolvedValue({ ...FLEET, docsFolderPath: '/work/elsewhere' });
      await openAt('/project/p-fleet', { api });
      await userEvent.click(await screen.findByRole('button', { name: 'Change…' }));

      const field = screen.getByRole('textbox', { name: 'Docs folder' });
      await userEvent.clear(field);
      await userEvent.type(field, '/work/elsewhere');
      await userEvent.click(screen.getByTestId('project-save'));

      const card = screen.getByRole('region', { name: 'Docs folder' });
      expect(await within(card).findByText('/work/elsewhere')).toBeInTheDocument();
      expect(screen.queryByRole('group', { name: 'Edit docs folder' })).toBeNull();
      expect(api.updateProject).toHaveBeenCalledExactlyOnceWith('p-fleet', { docsFolderPath: '/work/elsewhere' });
    });

    it('user cancels the edit, keeps the path and gets the focus back on Change…', async () => {
      await openAt('/project/p-fleet');
      await userEvent.click(await screen.findByRole('button', { name: 'Change…' }));

      await userEvent.click(screen.getByTestId('project-cancel'));

      expect(screen.queryByRole('group', { name: 'Edit docs folder' })).toBeNull();
      expect(screen.getByText('/work/fleet-docs')).toBeInTheDocument();
      await waitFor(() => expect(screen.getByRole('button', { name: 'Change…' })).toHaveFocus());
    });
  });

  describe('the documents of the docs folder', () => {
    const FILES_BY_FOLDER: Record<string, number> = { specs: 7, plans: 1, handoffs: 0, reports: 2 };
    const notesOfEachFolder = (_projectId: string, folder: string) =>
      Promise.resolve(notesStoredAs({ files: FILES_BY_FOLDER[folder], inAppOnly: 3 }));

    const folderLinks = async () =>
      within(await screen.findByRole('group', { name: 'Documents by folder' })).getAllByRole('link');

    it('user sees how many files each docs folder holds, not counting the notes kept only in the app', async () => {
      await openAt('/project/p-fleet', { api: fakeApi({ listNotesInFolder: notesOfEachFolder }) });

      const links = await folderLinks();

      const expected = [['specs/', '7 files'], ['plans/', '1 file'], ['handoffs/', '0 files'], ['reports/', '2 files']] as const;
      await waitFor(() => expected.forEach(([name, count], index) => {
        expect(within(links[index]!).getByText(name)).toBeInTheDocument();
        expect(within(links[index]!).getByText(count)).toBeInTheDocument();
      }));
      expect(links).toHaveLength(4);
    });

    const specsLink = async () => (await folderLinks())[0]!;

    const changeDocsFolderTo = async (path: string) => {
      await userEvent.click(screen.getByRole('button', { name: 'Change…' }));
      const field = screen.getByRole('textbox', { name: 'Docs folder' });
      await userEvent.clear(field);
      await userEvent.type(field, path);
      await userEvent.click(screen.getByTestId('project-save'));
    };

    it('user sees the numbers of the new docs folder after Change…', async () => {
      const api = fakeApi({ listNotesInFolder: () => Promise.resolve(notesStoredAs({ files: 7 })) });
      api.updateProject.mockResolvedValue({ ...FLEET, docsFolderPath: '/work/elsewhere' });
      await openAt('/project/p-fleet', { api });
      const specs = await specsLink();
      expect(await within(specs).findByText('7 files')).toBeInTheDocument();

      api.listNotesInFolder.mockResolvedValue(notesStoredAs({ files: 4 }));
      await changeDocsFolderTo('/work/elsewhere');

      expect(await within(await specsLink()).findByText('4 files')).toBeInTheDocument();
    });

    it('user sees the header counts read again after Change…', async () => {
      const api = fakeApi();
      api.updateProject.mockResolvedValue({ ...FLEET, docsFolderPath: '/work/elsewhere' });
      await openAt('/project/p-fleet', { api });
      await waitFor(() => expect(countOf('Handoffs')).toHaveTextContent('5'));

      api.listHandoffs.mockResolvedValue({ items: [], total: 9, limit: 200, offset: 0 });
      await changeDocsFolderTo('/work/elsewhere');

      await waitFor(() => expect(countOf('Handoffs')).toHaveTextContent('9'));
    });

    it('user sets a first docs folder and sees the four folders with their numbers', async () => {
      const api = fakeApi({ listNotesInFolder: () => Promise.resolve(notesStoredAs({ files: 3 })) });
      api.updateProject.mockResolvedValue({ ...ARMADA, docsFolderPath: '/work/armada-docs' });
      await openAt('/project/p-armada', { api });
      await screen.findByRole('region', { name: 'Docs folder' });

      await changeDocsFolderTo('/work/armada-docs');

      const links = await folderLinks();
      expect(links).toHaveLength(4);
      await waitFor(() => links.forEach((link) => expect(within(link).getByText('3 files')).toBeInTheDocument()));
    });

    it('user sees the numbers of the project switched to when Change… answers after the switch', async () => {
      let answerSave: (saved: Project) => void = () => undefined;
      const armadaWithFolder = { ...ARMADA, docsFolderPath: '/work/armada-docs' };
      const listNotesInFolder = (projectId: string) => Promise.resolve(notesStoredAs({ files: projectId === FLEET.id ? 7 : 2 }));
      const api = fakeApi({ projects: [FLEET, armadaWithFolder], listNotesInFolder });
      api.updateProject.mockReturnValue(new Promise<Project>((resolve) => (answerSave = resolve)));
      const { harness } = await openAt('/project/p-fleet', { api });
      await specsLink();
      await changeDocsFolderTo('/work/elsewhere');
      await chooseProject('Armada');
      expect(await within(await specsLink()).findByText('2 files')).toBeInTheDocument();

      answerSave({ ...FLEET, docsFolderPath: '/work/elsewhere' });
      await new Promise((resolve) => setTimeout(resolve));
      harness.detectChanges();

      expect(within(await specsLink()).getByText('2 files')).toBeInTheDocument();
      expect(screen.queryByText('7 files')).toBeNull();
    });

    it('user keeps the numbers of the new docs folder when those of the old one arrive late', async () => {
      const lateAnswers: ((page: Page<unknown>) => void)[] = [];
      const api = fakeApi({ listNotesInFolder: () => new Promise((resolve) => lateAnswers.push(resolve)) });
      api.updateProject.mockResolvedValue({ ...FLEET, docsFolderPath: '/work/elsewhere' });
      const { harness } = await openAt('/project/p-fleet', { api });
      await specsLink();

      api.listNotesInFolder.mockResolvedValue(notesStoredAs({ files: 4 }));
      await changeDocsFolderTo('/work/elsewhere');
      expect(await within(await specsLink()).findByText('4 files')).toBeInTheDocument();
      lateAnswers.forEach((answer) => answer(notesStoredAs({ files: 7 })));
      await new Promise((resolve) => setTimeout(resolve));
      harness.detectChanges();

      expect(within(await specsLink()).getByText('4 files')).toBeInTheDocument();
    });

    it('user sees the folder numbers of the project switched to, not of the previous one', async () => {
      const lateFleetAnswers: ((page: Page<unknown>) => void)[] = [];
      const listNotesInFolder = (projectId: string) =>
        projectId === FLEET.id ? new Promise<Page<unknown>>((resolve) => lateFleetAnswers.push(resolve)) : Promise.resolve(notesStoredAs({ files: 2 }));
      const armadaWithFolder = { ...ARMADA, docsFolderPath: '/work/armada-docs' };
      const { harness } = await openAt('/project/p-fleet', { api: fakeApi({ projects: [FLEET, armadaWithFolder], listNotesInFolder }) });
      await specsLink();

      await chooseProject('Armada');
      expect(await within(await specsLink()).findByText('2 files')).toBeInTheDocument();
      lateFleetAnswers.forEach((answer) => answer(notesStoredAs({ files: 7 })));
      await new Promise((resolve) => setTimeout(resolve));
      harness.detectChanges();

      expect(within(await specsLink()).getByText('2 files')).toBeInTheDocument();
      expect(screen.queryByText('7 files')).toBeNull();
    });

    it('user sees a waiting mark on each folder until its number arrives', async () => {
      const never = () => new Promise<Page<unknown>>(() => undefined);
      await openAt('/project/p-fleet', { api: fakeApi({ listNotesInFolder: never }) });

      const links = await folderLinks();

      links.forEach((link) => expect(within(link).getByText('…')).toBeInTheDocument());
    });

    it('user is told which folder could not be read and still sees the others', async () => {
      const listNotesInFolder = (_projectId: string, folder: string) =>
        folder === 'plans' ? Promise.reject(new Error('down')) : Promise.resolve(notesStoredAs({ files: 2 }));
      await openAt('/project/p-fleet', { api: fakeApi({ listNotesInFolder }) });
      const [specs, plans] = await folderLinks();

      expect(await within(plans!).findByText("Couldn't load")).toBeInTheDocument();
      expect(within(specs!).getByText('2 files')).toBeInTheDocument();
      expect(screen.getAllByText("Couldn't load")).toHaveLength(1);
    });

    it('user sees no folders for a project without a docs folder', async () => {
      const { api } = await openAt('/project/p-armada');

      await screen.findByRole('region', { name: 'Docs folder' });

      expect(screen.queryByRole('group', { name: 'Documents by folder' })).toBeNull();
      expect(api.listNotesInFolder).not.toHaveBeenCalled();
    });

    it('user opens the notes of the project from a folder', async () => {
      await openAt('/project/p-fleet');

      const links = await folderLinks();

      expect(links.map((link) => link.getAttribute('href'))).toEqual(Array(4).fill('/notes?projectId=p-fleet'));
    });
  });

  describe('the layout', () => {
    it('user sees the counts directly under the heading, with no Overview card', async () => {
      await openAt('/project/p-fleet');
      await screen.findByRole('heading', { level: 1, name: 'Fleet' });

      expect(screen.queryByRole('region', { name: 'Overview' })).toBeNull();
      expect(screen.queryByRole('heading', { name: 'Overview' })).toBeNull();
    });

    it('user reads the page in order: counts, docs folder, managers and sessions, then the quick actions', async () => {
      await openAt('/project/p-fleet');
      await screen.findByRole('heading', { level: 1, name: 'Fleet' });

      const inPageOrder = [
        countOf('Notes'),
        screen.getByRole('region', { name: 'Docs folder' }),
        screen.getByRole('region', { name: 'Managers' }),
        screen.getByRole('region', { name: 'Sessions' }),
        screen.getByRole('navigation', { name: 'Quick actions' }),
      ];

      inPageOrder.slice(1).forEach((element, index) => {
        const isAfterPrevious = inPageOrder[index]!.compareDocumentPosition(element) & Node.DOCUMENT_POSITION_FOLLOWING;
        expect(isAfterPrevious).toBeTruthy();
      });
    });
  });

  describe('the counts', () => {
    it('user opens the notes, the tables or the handoffs of the project from their count', async () => {
      await openAt('/project/p-fleet');
      await screen.findByRole('heading', { level: 1, name: 'Fleet' });

      expect(countOf('Notes')).toHaveAttribute('href', '/notes?projectId=p-fleet');
      expect(countOf('Tables')).toHaveAttribute('href', '/tables?projectId=p-fleet');
      expect(countOf('Handoffs')).toHaveAttribute('href', '/notes?projectId=p-fleet');
    });

    it('user sees how many notes, tables and handoffs the project has', async () => {
      await openAt('/project/p-fleet');

      await waitFor(() => expect(countOf('Notes')).toHaveTextContent('12'));
      expect(countOf('Tables')).toHaveTextContent('3');
      expect(countOf('Handoffs')).toHaveTextContent('5');
    });

    it('user sees 0, never a blank, for a project without notes, tables or handoffs', async () => {
      const api = fakeApi({
        listNotes: () => Promise.resolve({ items: [], total: 0, limit: 1, offset: 0 }),
        listDataStores: () => Promise.resolve(pageOf([])),
        listHandoffs: () => Promise.resolve({ items: [], total: 0, limit: 200, offset: 0 }),
      });
      await openAt('/project/p-fleet', { api });

      await waitFor(() => expect(countOf('Notes')).toHaveTextContent('0'));
      expect(countOf('Tables')).toHaveTextContent('0');
      expect(countOf('Handoffs')).toHaveTextContent('0');
    });

    it('user still sees the other counts and the rest of the page when one count fails', async () => {
      const api = fakeApi({ listDataStores: () => Promise.reject(new Error('boom')) });
      await openAt('/project/p-fleet', { api });

      await waitFor(() => expect(countOf('Tables')).toHaveTextContent("Couldn't load"));
      expect(countOf('Notes')).toHaveTextContent('12');
      expect(countOf('Handoffs')).toHaveTextContent('5');
      expect(screen.getByRole('heading', { level: 1, name: 'Fleet' })).toBeInTheDocument();
      expect(screen.getByRole('region', { name: 'Docs folder' })).toBeInTheDocument();
    });
  });

  describe('the managers and sessions of the project', () => {
    it('user sees the managers and the sessions of this project only, each linking to its screen', async () => {
      const sessions = [manager(), worker(), manager({ id: 'm2', name: 'Other manager', projectId: ARMADA.id }), worker({ id: 's2', name: 'Elsewhere', projectId: ARMADA.id }), worker({ id: 's3', name: 'Loose', projectId: undefined })];
      await openAt('/project/p-fleet', { sessions });

      const managers = await screen.findByRole('region', { name: 'Managers' });
      const sessionsRegion = screen.getByRole('region', { name: 'Sessions' });

      expect(within(managers).getByRole('link', { name: /Capitaine/ })).toHaveAttribute('href', '/manager/m1');
      expect(within(sessionsRegion).getByRole('link', { name: /Gimli/ })).toHaveAttribute('href', '/session/s1');
      expect(screen.queryByText(/Other manager/)).toBeNull();
      expect(screen.queryByText(/Elsewhere/)).toBeNull();
      expect(screen.queryByText(/Loose/)).toBeNull();
    });

    it('user sees the state of each session, a closed one included', async () => {
      await openAt('/project/p-fleet', { sessions: [manager({ state: 'closed' }), worker()] });

      const managers = await screen.findByRole('region', { name: 'Managers' });
      const sessionsRegion = screen.getByRole('region', { name: 'Sessions' });

      expect(within(managers).getByTestId('state-chip')).toHaveAttribute('data-state', 'closed');
      expect(within(sessionsRegion).getByTestId('state-chip')).toHaveAttribute('data-state', 'generating');
    });

    it('user sees how many managers and sessions the project has and the model of each', async () => {
      await openAt('/project/p-fleet', { sessions: [manager({ model: 'opus' }), worker({ model: 'haiku' }), worker({ id: 's2', name: 'Boromir', model: 'sonnet' })] });

      const managers = await screen.findByRole('region', { name: 'Managers' });
      const sessionsRegion = screen.getByRole('region', { name: 'Sessions' });

      expect(within(managers).getByTestId('list-count')).toHaveTextContent('1');
      expect(within(sessionsRegion).getByTestId('list-count')).toHaveTextContent('2');
      expect(within(managers).getByRole('link', { name: /Capitaine/ })).toHaveTextContent('opus');
      expect(within(sessionsRegion).getByRole('link', { name: /Gimli/ })).toHaveTextContent('haiku');
    });

    it('user reads each manager\'s pulse interval and live children count next to its model', async () => {
      const capitaineView = { sessionId: 'm1', pulseSeconds: 300, childrenCap: 8, childrenCount: 2 };
      const closedSinceTheLastAnnouncement = worker({ id: 's2', state: 'closed' });
      await openAt('/project/p-fleet', { sessions: [manager({ model: 'sonnet' }), worker(), closedSinceTheLastAnnouncement], managers: [capitaineView] });

      const managers = await screen.findByRole('region', { name: 'Managers' });

      expect(within(managers).getByTestId('manager-row-meta')).toHaveTextContent('sonnet · pulse 5 min · 1/8');
    });

    it('user reads the observed model of each row, and that it is unknown before the launch answers', async () => {
      const capitaineView = { sessionId: 'm1', pulseSeconds: 300, childrenCap: 8, childrenCount: 2 };
      await openAt('/project/p-fleet', {
        sessions: [manager({ model: 'sonnet', resolvedModel: 'claude-opus-5-6' }), worker({ model: 'haiku' })],
        managers: [capitaineView],
      });

      const managers = await screen.findByRole('region', { name: 'Managers' });
      const sessionsRegion = screen.getByRole('region', { name: 'Sessions' });

      expect(within(managers).getByTestId('manager-row-meta')).toHaveTextContent('claude-opus-5-6 · pulse 5 min · 1/8');
      expect(within(managers).getByTestId('manager-row-meta')).toHaveAttribute('title', 'claude-opus-5-6 · requested sonnet');
      expect(within(sessionsRegion).getByTitle('model unknown · requested haiku').textContent?.trim()).toBe('model unknown · requested haiku');
    });

    it('user is told there is no manager and no session yet', async () => {
      await openAt('/project/p-fleet');

      expect(await within(await screen.findByRole('region', { name: 'Managers' })).findByText('No managers in this project.')).toBeInTheDocument();
      expect(within(screen.getByRole('region', { name: 'Sessions' })).getByText('No sessions in this project.')).toBeInTheDocument();
    });
  });

  describe('the worktrees and the post-create hook', () => {
    const worktreeOf = (branch: string, repoPath: string) => ({
      repoPath, path: `${repoPath}-wt/${branch}`, branch, head: 'abc1234', isMain: false, isDetached: false, isLocked: false, isPrunable: false,
      isDirty: false, isInUse: false, isUnderWorktreesRoot: true, removable: true,
    });

    it('user sees the worktrees of the project and the post-create hook setting', async () => {
      const api = fakeApi();
      api.listWorktrees.mockImplementation((projectId: string) => Promise.resolve({ items: projectId === 'p-fleet' ? [worktreeOf('fleet-branch', '/src/fleet')] : [], total: 1 }));
      await openAt('/project/p-fleet', { api });

      const worktrees = await screen.findByRole('region', { name: 'Repositories & worktrees' });

      expect(await within(worktrees).findByText('fleet-branch')).toBeInTheDocument();
      expect(screen.getByRole('region', { name: 'Post-create hook' })).toBeInTheDocument();
    });

    it('user switches project and sees the worktrees of the other one only', async () => {
      const api = fakeApi();
      api.listWorktrees.mockImplementation((projectId: string) =>
        Promise.resolve({ items: [worktreeOf(projectId === 'p-fleet' ? 'fleet-branch' : 'armada-branch', '/src/repo')], total: 1 }),
      );
      await openAt('/project/p-fleet', { api });
      expect(await screen.findByText('fleet-branch')).toBeInTheDocument();

      await chooseProject('Armada');

      expect(await screen.findByText('armada-branch')).toBeInTheDocument();
      expect(screen.queryByText('fleet-branch')).not.toBeInTheDocument();
    });

    it('user saves a hook and the page shows it', async () => {
      const api = fakeApi();
      api.updateProject.mockResolvedValue({ ...FLEET, postCreateHookScript: '/hooks/setup.sh' });
      await openAt('/project/p-fleet', { api });
      await userEvent.click(await screen.findByRole('button', { name: 'Set a hook…' }));

      await userEvent.type(screen.getByRole('textbox', { name: 'Script path' }), '/hooks/setup.sh');
      await userEvent.click(screen.getByRole('button', { name: 'Save' }));

      expect(await screen.findByText('/hooks/setup.sh')).toBeInTheDocument();
      expect(api.updateProject).toHaveBeenCalledWith('p-fleet', { postCreateHookScript: '/hooks/setup.sh', postCreateHookTimeoutSeconds: null });
    });
  });

  describe('the quick actions', () => {
    it('user starts a session, opens the notes or the tables of this project', async () => {
      await openAt('/project/p-fleet');
      const actions = await screen.findByRole('navigation', { name: 'Quick actions' });

      expect(within(actions).getByRole('link', { name: 'New session' })).toHaveAttribute('href', '/new?projectId=p-fleet');
      expect(within(actions).getByRole('link', { name: 'Notes' })).toHaveAttribute('href', '/notes?projectId=p-fleet');
      expect(within(actions).getByRole('link', { name: 'Tables' })).toHaveAttribute('href', '/tables?projectId=p-fleet');
    });
  });
});
