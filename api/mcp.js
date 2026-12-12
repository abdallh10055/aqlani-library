const library = require('./library');

const tools = [
  { name: 'read_library', description: 'Read published stories, collections, and wishes', inputSchema: { type: 'object', properties: {} } },
  { name: 'submit_story', description: 'Submit a story for developer moderation', inputSchema: { type: 'object', required: ['name', 'title', 'story'], properties: { name: { type: 'string' }, title: { type: 'string' }, story: { type: 'object' }, cover: { type: 'object' } } } },
  { name: 'submit_collection', description: 'Submit a playlist/collection for developer approval', inputSchema: { type: 'object', required: ['title', 'description', 'cover'], properties: { title: { type: 'string' }, description: { type: 'string' }, cover: { type: 'object' } } } },
  { name: 'direct_publish_story', description: 'Immediately publish a story as the developer', inputSchema: { type: 'object', required: ['title', 'story'], properties: { title: { type: 'string' }, name: { type: 'string' }, story: { type: 'object' }, cover: { type: 'object' } } } },
  { name: 'direct_publish_collection', description: 'Immediately publish a playlist/collection as the developer', inputSchema: { type: 'object', required: ['title', 'description', 'cover'], properties: { title: { type: 'string' }, description: { type: 'string' }, cover: { type: 'object' } } } },
  { name: 'update_story', description: 'Edit a published story', inputSchema: { type: 'object', required: ['id'], properties: { id: { type: 'string' }, title: { type: 'string' }, author: { type: 'string' }, description: { type: 'string' }, cover: { type: 'object' }, removeCover: { type: 'boolean' } } } },
  { name: 'update_collection', description: 'Edit a published playlist/collection', inputSchema: { type: 'object', required: ['id'], properties: { id: { type: 'string' }, title: { type: 'string' }, description: { type: 'string' }, cover: { type: 'object' }, removeCover: { type: 'boolean' } } } },
  { name: 'remove_story', description: 'Delete a published or pending story', inputSchema: { type: 'object', required: ['id', 'state'], properties: { id: { type: 'string' }, state: { enum: ['pending', 'published', 'repository'] } } } },
  { name: 'remove_collection', description: 'Delete a published or pending collection', inputSchema: { type: 'object', required: ['id', 'state'], properties: { id: { type: 'string' }, state: { enum: ['pending', 'published'] } } } },
  { name: 'admin_data', description: 'Read pending and published content for the developer', inputSchema: { type: 'object', properties: {} } }
];

const actionByTool = {
  read_library: null,
  submit_story: 'submitStory',
  submit_collection: 'submitCollection',
  direct_publish_story: 'directPublishStory',
  direct_publish_collection: 'directPublishCollection',
  update_story: 'updateStory',
  update_collection: 'updateCollection',
  remove_story: 'removeStory',
  remove_collection: 'removeCollection',
  admin_data: 'adminData'
};

function bearerPassword(req) {
  const authorization = req.headers?.authorization || '';
  return authorization.startsWith('Bearer ') ? authorization.slice(7) : null;
}

async function callLibrary(method, body) {
  return new Promise(resolve => {
    const response = {
      statusCode: 200,
      setHeader() {},
      end(value) { resolve({ status: this.statusCode, body: JSON.parse(value) }); }
    };
    library({ method, body }, response);
  });
}

module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  if (req.method === 'OPTIONS') return res.end();

  if (req.method === 'GET') {
    res.setHeader('Content-Type', 'application/json');
    return res.end(JSON.stringify({
      name: 'aqlani-library',
      protocolVersion: '2025-03-26',
      transport: 'streamable-http',
      endpoint: '/api/mcp',
      authentication: 'Authorization: Bearer <UPLOAD_PASSWORD>',
      tools
    }));
  }
  if (req.method !== 'POST') {
    res.statusCode = 405;
    res.setHeader('Content-Type', 'application/json');
    return res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32601, message: 'Method not allowed' }, id: null }));
  }
  res.setHeader('Content-Type', 'application/json');
  const message = typeof req.body === 'string' ? JSON.parse(req.body) : (req.body || {});
  const id = message.id ?? null;
  if (message.jsonrpc !== '2.0') {
    res.statusCode = 400;
    return res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32600, message: 'Invalid JSON-RPC request' }, id }));
  }
  if (message.method === 'initialize') {
    return res.end(JSON.stringify({
      jsonrpc: '2.0',
      id,
      result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'aqlani-library', version: '2.0.0' } }
    }));
  }
  if (message.method === 'tools/list') {
    return res.end(JSON.stringify({ jsonrpc: '2.0', id, result: { tools } }));
  }
  if (message.method === 'tools/call') {
    const name = message.params?.name;
    if (!actionByTool.hasOwnProperty(name)) {
      return res.end(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32602, message: 'Unknown tool' } }));
    }
    const password = bearerPassword(req) || message.params?.arguments?.password;
    const args = { ...(message.params?.arguments || {}) };
    if (password) args.password = password;
    if (password && actionByTool[name]) args.action = actionByTool[name];
    let result;
    if (name === 'read_library') result = await callLibrary('GET');
    else if (!password) result = { status: 401, body: { error: 'Authorization required' } };
    else result = await callLibrary('POST', args);
    return res.end(JSON.stringify({
      jsonrpc: '2.0',
      id,
      result: {
        isError: result.status >= 400,
        content: [{ type: 'text', text: JSON.stringify(result.body, null, 2) }]
      }
    }));
  }
  res.statusCode = 404;
  res.end(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } }));
};
