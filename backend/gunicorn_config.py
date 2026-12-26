"""Gunicorn configuration for Azure App Service"""
import os

# Server socket
bind = f"0.0.0.0:{os.getenv('PORT', '8000')}"
backlog = 2048

# Worker processes
# Use fewer workers on Azure to avoid memory issues
workers = int(os.getenv('WEB_CONCURRENCY', '2'))
worker_class = 'uvicorn.workers.UvicornWorker'
worker_connections = 1000
timeout = 120  # Increased timeout for slow startup (database connections, etc.)
keepalive = 5

# Preload app to share memory between workers and speed up startup
preload_app = True

# Restart workers after handling this many requests (prevents memory leaks)
max_requests = 1000
max_requests_jitter = 50

# Logging
accesslog = '-'
errorlog = '-'
loglevel = os.getenv('LOG_LEVEL', 'info')
access_log_format = '%(h)s %(l)s %(u)s %(t)s "%(r)s" %(s)s %(b)s "%(f)s" "%(a)s" %(D)s'

# Process naming
proc_name = 'theratrack-api'

# Server mechanics
daemon = False
pidfile = None
umask = 0
user = None
group = None
tmp_upload_dir = None

# SSL (if needed in future)
# keyfile = None
# certfile = None

