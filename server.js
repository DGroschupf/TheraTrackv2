const express = require('express');
const path = require('path');
const fs = require('fs');

const app = express();
const PORT = process.env.PORT || 8080;

// Serve static files from the React app build directory
const staticPath = path.join(__dirname, 'frontend', 'dist');

// Debug: Log paths and check if directory exists
console.log('Starting server...');
console.log('__dirname:', __dirname);
console.log('staticPath:', staticPath);
console.log('staticPath exists:', fs.existsSync(staticPath));

if (!fs.existsSync(staticPath)) {
  console.error(`ERROR: Static files directory not found: ${staticPath}`);
  console.error('Please ensure frontend/dist exists in the deployment package.');
}

app.use(express.static(staticPath));

// API proxy - forward API requests to backend if needed
// Uncomment and configure if you need to proxy API requests
// const { createProxyMiddleware } = require('http-proxy-middleware');
// app.use('/api', createProxyMiddleware({
//   target: process.env.API_URL || 'http://localhost:8000',
//   changeOrigin: true,
// }));

// SPA fallback: send all non-API requests to index.html
// This allows React Router to handle client-side routing
// This must come after static middleware but before error handler
app.get('*', (req, res, next) => {
  // Don't redirect API requests
  if (req.path.startsWith('/api')) {
    return res.status(404).json({ error: 'API endpoint not found' });
  }
  
  // Check if file exists, if not send index.html for SPA routing
  res.sendFile(path.join(staticPath, 'index.html'), (err) => {
    if (err) {
      next(err);
    }
  });
});

// Error handling middleware (must be last)
app.use((err, req, res, next) => {
  console.error('Server error:', err);
  res.status(err.status || 500).json({ 
    error: err.message || 'Internal server error' 
  });
});

app.listen(PORT, () => {
  console.log(`Server is running on port ${PORT}`);
  console.log(`Serving static files from: ${staticPath}`);
});

