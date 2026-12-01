const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
const playerCode = html.slice(html.indexOf('\tclass Player{'), html.indexOf('\tfunction updatePlayingSongStats'));
const imageCode = html.slice(html.indexOf('\tasync function downloadDriveFileUrl'), html.indexOf('\tfunction removePreloadedSong'));

function deferred() {
	let resolve;
	const promise = new Promise((done) => { resolve = done; });
	return { promise, resolve };
}

function setup({ list, getInfo, fetch }) {
	const revoked = [];
	const errors = [];
	const images = {
		children: [],
		replaceChildren() { this.children = []; this.textContent = ''; },
		appendChild(child) { this.children.push(child); }
	};
	let nextUrl = 0;
	const context = vm.createContext({
		document: {
			getElementById: () => images,
			createElement: () => ({})
		},
		URL: {
			createObjectURL: () => 'blob:' + ++nextUrl,
			revokeObjectURL: (url) => revoked.push(url)
		},
		Blob,
		fetch,
		G_TOKEN: 'token',
		hasValidGoogleToken: () => true,
		gapi: { client: { drive: { files: { list } } } },
		whenGetInfo: getInfo,
		navigator: {},
		console: { error: (...args) => errors.push(args) },
		recordPlaybackEvent: () => {},
		pause: () => {},
		isPaused: () => true,
		waitingForNextSong: false,
		saveCall: 0,
		preLoads: {},
		loadingConst: 'loading',
		registerMedia: () => {},
		localStorage: { setItem: () => {} },
		songList: [],
		setPlayingTags: () => {},
		getSongTags: () => ({}),
		getTagsFromTree: () => {},
		getFileTags: () => {},
		setTimeout: () => {},
		updatePlayingSongStats: () => {},
		removeFromPlaylist: () => {},
		loadPreLoads: () => {},
		SongTags: class {}
	});
	vm.runInContext(playerCode + imageCode + '\nglobalThis.Player = Player;', context);
	const audio = { addEventListener() {}, pause() {} };
	const player = new context.Player(audio);
	function select(id) {
		context.preLoads[id] = { url: 'audio:' + id };
		player.loadSong({ i: id, f: 'outdated-folder', s: '-' });
		audio.onplaying();
	}
	return { images, revoked, errors, audio, player, select };
}

async function eventually(check) {
	for (let i = 0; i < 50; i++) {
		if (check()) return;
		await new Promise((resolve) => setImmediate(resolve));
	}
	assert.fail('Timed out waiting for image loading');
}

test('inline scripts are syntactically valid', () => {
	for (const match of html.matchAll(/<script>([\s\S]*?)<\/script>/g)) {
		new vm.Script(match[1]);
	}
});

test('playing loads every page of images from the current Drive folder and resume does not reload', async () => {
	const requests = [];
	const downloads = [];
	const app = setup({
		getInfo: async () => ({ result: { parents: ['actual-folder'] } }),
		list: async (request) => {
			requests.push(request);
			return request.pageToken
				? { result: { files: [{ id: 'two', name: 'Two.png', mimeType: 'image/png' }] } }
				: { result: { files: [{ id: 'one', name: 'One.jpg', mimeType: 'image/jpeg' }], nextPageToken: 'next' } };
		},
		fetch: async (url, options) => {
			downloads.push({ url, options });
			return { ok: true, blob: async () => new Blob(['image'], { type: 'image/png' }) };
		}
	});
	app.select('song');
	await eventually(() => app.images.children.length === 2);
	assert.match(requests[0].q, /'actual-folder' in parents/);
	assert.match(requests[0].q, /mimeType contains 'image\/'/);
	assert.equal(requests[1].pageToken, 'next');
	assert.deepEqual(app.images.children.map((image) => image.alt), ['One.jpg', 'Two.png']);
	assert.equal(downloads[0].options.headers.Authorization, 'Bearer token');
	app.audio.onplaying();
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(requests.length, 2);
});

test('switching songs clears and revokes images and discards late downloads', async () => {
	const slow = deferred();
	const app = setup({
		getInfo: async (id) => ({ result: { parents: [id] } }),
		list: async (request) => ({
			result: { files: request.q.includes("'first'") ? [
				{ id: 'shown', name: 'shown', mimeType: 'image/png' },
				{ id: 'slow', name: 'slow', mimeType: 'image/png' }
			] : [{ id: 'new', name: 'new', mimeType: 'image/png' }] }
		}),
		fetch: async (url) => {
			if (url.includes('/slow?')) await slow.promise;
			return { ok: true, blob: async () => new Blob(['image'], { type: 'image/png' }) };
		}
	});
	app.select('first');
	await eventually(() => app.images.children.length === 1);
	app.select('second');
	assert.deepEqual(app.revoked, ['blob:1']);
	await eventually(() => app.images.children.length === 1);
	assert.equal(app.images.children[0].alt, 'new');
	slow.resolve();
	await eventually(() => app.revoked.length === 2);
	assert.equal(app.images.children[0].alt, 'new');
	assert.equal(app.revoked[1], 'blob:3');
	app.player.kill();
	assert.deepEqual(app.revoked, ['blob:1', 'blob:3', 'blob:2']);
	assert.equal(app.images.children.length, 0);
});

test('Drive failures are visible and do not stop subsequent images', async () => {
	const app = setup({
		getInfo: async () => ({ result: { parents: ['folder'] } }),
		list: async () => ({ result: { files: [
			{ id: 'bad', name: 'bad.png', mimeType: 'image/png' },
			{ id: 'good', name: 'good.png', mimeType: 'image/png' }
		] } }),
		fetch: async (url) => url.includes('/bad?')
			? { ok: false, status: 403 }
			: { ok: true, blob: async () => new Blob(['image'], { type: 'image/png' }) }
	});
	app.select('song');
	await eventually(() => app.images.children.length === 2);
	assert.equal(app.images.children[0].textContent, 'Could not load image: bad.png');
	assert.equal(app.images.children[1].alt, 'good.png');
	assert.equal(app.errors.length, 1);
});

test('a folder lookup failure is visible', async () => {
	const app = setup({
		getInfo: async () => { throw new Error('Forbidden'); },
		list: async () => { throw new Error('Unexpected list'); },
		fetch: async () => { throw new Error('Unexpected download'); }
	});
	app.select('song');
	await eventually(() => app.errors.length === 1);
	assert.equal(app.images.textContent, "Could not load images from this song's folder.");
});

test('empty song folder falls back one level and loads all parent image pages', async () => {
	const requests = [];
	const lookups = [];
	const app = setup({
		getInfo: async (id) => {
			lookups.push(id);
			return { result: { parents: [id === 'song' ? 'folder' : 'parent'] } };
		},
		list: async (request) => {
			requests.push(request);
			if (request.q.includes("'folder'")) {
				return { result: { files: [], nextPageToken: request.pageToken ? undefined : 'empty-page' } };
			}
			return { result: {
				files: [{ id: request.pageToken ? 'two' : 'one', name: request.pageToken ? 'two' : 'one', mimeType: 'image/png' }],
				nextPageToken: request.pageToken ? undefined : 'next'
			} };
		},
		fetch: async () => ({ ok: true, blob: async () => new Blob(['image'], { type: 'image/png' }) })
	});
	app.select('song');
	await eventually(() => app.images.children.length === 2);
	assert.deepEqual(lookups, ['song', 'folder']);
	assert.equal(requests.length, 4);
	assert.equal(requests[1].pageToken, 'empty-page');
	assert.match(requests[2].q, /'parent' in parents/);
	assert.equal(requests[3].pageToken, 'next');
	assert.deepEqual(app.images.children.map((image) => image.alt), ['one', 'two']);
});

test('an image on a later song-folder page prevents the fallback even when its download fails', async () => {
	const lookups = [];
	const app = setup({
		getInfo: async (id) => { lookups.push(id); return { result: { parents: ['folder'] } }; },
		list: async (request) => request.pageToken
			? { result: { files: [{ id: 'bad', name: 'bad.png', mimeType: 'image/png' }] } }
			: { result: { files: [], nextPageToken: 'next' } },
		fetch: async () => ({ ok: false, status: 403 })
	});
	app.select('song');
	await eventually(() => app.images.children.length === 1);
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(app.images.children[0].textContent, 'Could not load image: bad.png');
	assert.deepEqual(lookups, ['song']);
});

test('an empty folder with no parent leaves images empty', async () => {
	const lookups = [];
	const app = setup({
		getInfo: async (id) => {
			lookups.push(id);
			return { result: id === 'song' ? { parents: ['folder'] } : {} };
		},
		list: async () => ({ result: { files: [] } }),
		fetch: async () => { throw new Error('Unexpected download'); }
	});
	app.select('song');
	await eventually(() => lookups.length === 2);
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(app.images.children.length, 0);
	assert.equal(app.errors.length, 0);
});

test('an empty parent folder does not trigger a search farther up', async () => {
	const lookups = [];
	const requests = [];
	const app = setup({
		getInfo: async (id) => {
			lookups.push(id);
			return { result: { parents: [id === 'song' ? 'folder' : 'parent'] } };
		},
		list: async (request) => { requests.push(request.q); return { result: { files: [] } }; },
		fetch: async () => { throw new Error('Unexpected download'); }
	});
	app.select('song');
	await eventually(() => requests.length === 2);
	await new Promise((resolve) => setImmediate(resolve));
	assert.deepEqual(lookups, ['song', 'folder']);
	assert.match(requests[1], /'parent' in parents/);
	assert.equal(app.images.children.length, 0);
});

test('a late parent lookup cannot load images for a previous song', async () => {
	const slowParent = deferred();
	const requests = [];
	const app = setup({
		getInfo: async (id) => {
			if (id === 'old-folder') return slowParent.promise;
			return { result: { parents: [id === 'old-song' ? 'old-folder' : 'new-folder'] } };
		},
		list: async (request) => {
			requests.push(request.q);
			return { result: { files: request.q.includes("'new-folder'")
				? [{ id: 'new', name: 'new', mimeType: 'image/png' }] : [] } };
		},
		fetch: async () => ({ ok: true, blob: async () => new Blob(['image'], { type: 'image/png' }) })
	});
	app.select('old-song');
	await eventually(() => requests.length === 1);
	app.select('new-song');
	await eventually(() => app.images.children.length === 1);
	slowParent.resolve({ result: { parents: ['old-parent'] } });
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(requests.length, 2);
	assert.equal(app.images.children[0].alt, 'new');
});
