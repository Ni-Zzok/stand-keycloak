import React, { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import './style.css';

async function api(path, options = {}) {
  const response = await fetch('/api/' + path, { cache: 'no-store', ...options });
  const body = await response.json().catch(() => null);
  if (!response.ok) {
    const error = new Error(body?.error || 'Сервис временно недоступен.');
    error.status = response.status;
    throw error;
  }
  return body;
}

function App() {
  const [user, setUser] = useState();
  const [items, setItems] = useState([]);
  const [subject, setSubject] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(
    new URLSearchParams(location.search).has('login_error') ? 'Не удалось войти. Повторите попытку.' : '',
  );

  function showError(problem) {
    if (problem.status === 401) {
      setItems([]);
      setUser(null);
    }
    setError(problem.status ? problem.message : 'Сервис временно недоступен.');
  }

  async function load() {
    setBusy(true);
    setError('');
    try {
      setItems(await api('requests'));
    } catch (problem) {
      showError(problem);
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => {
    api('me').then(profile => {
      setUser(profile);
      load();
    }).catch(problem => {
      setUser(null);
      if (problem.status !== 401) showError(problem);
    });
  }, []);

  async function save(path, method, data) {
    setBusy(true);
    setError('');
    try {
      await api(path, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(data),
      });
      if (method === 'POST') setSubject('');
      await load();
    } catch (problem) {
      showError(problem);
      setBusy(false);
    }
  }

  const employee = user?.roles.includes('employee');
  const operator = user?.roles.includes('operator');
  return (
    <main>
      <header><span>Учебный стенд Keycloak</span><h1>Заявки</h1></header>
      {error && <p role="alert" className="error">{error}</p>}
      {user === undefined && <p role="status">Проверяем сессию…</p>}
      {user === null && <section><a href="/auth/login">Войти через Keycloak</a></section>}
      {user && <>
        <section className="list-heading">
          <div><strong>{user.name}</strong><br />
            <span className="muted">{operator ? 'Оператор' : 'Сотрудник'}</span>
          </div>
          <form method="post" action="/auth/logout"><button className="secondary">Выйти</button></form>
        </section>
        {employee && <section>
          <h2>Новая заявка</h2>
          <form onSubmit={event => {
            event.preventDefault();
            save('requests', 'POST', { subject: subject.trim() });
          }}>
            <label htmlFor="subject">Тема заявки</label>
            <input id="subject" required value={subject} maxLength={500}
              onChange={event => setSubject(event.target.value)} />
            <button disabled={busy || !subject.trim()}>Создать заявку</button>
          </form>
        </section>}
        <section>
          <div className="list-heading">
            <h2>{operator ? 'Все заявки' : 'Мои заявки'}</h2>
            <button className="secondary" disabled={busy} onClick={load}>Обновить</button>
          </div>
          {!items.length && !busy && !error && <p className="muted">Заявок пока нет.</p>}
          <ul>{items.map(item => <li key={item.id}>
            <strong>{item.subject}</strong>
            <span>{item.status === 'open' ? 'Открыта' : 'Закрыта'}</span>
            <time dateTime={item.created_at}>{new Date(item.created_at).toLocaleString('ru-RU')}</time>
            {operator && <button className="secondary" disabled={busy} onClick={() =>
              save('requests/' + item.id, 'PATCH', { status: item.status === 'open' ? 'closed' : 'open' })}>
              {item.status === 'open' ? 'Закрыть заявку' : 'Открыть заявку'}
            </button>}
          </li>)}</ul>
        </section>
      </>}
    </main>
  );
}

createRoot(document.getElementById('root')).render(<App />);
