import React from 'react';

const h = React.createElement;

export function ProductShareCardPlaceholder({ model, size = 160 } = {}) {
  if (!model || typeof model !== 'object') {
    throw new TypeError('ProductShareCardPlaceholder requires a public product model.');
  }

  return h('div', {
    style: {
      width: size,
      height: size,
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'center',
      border: '1px solid #d7e0ea',
      borderRadius: Math.round(size * 0.2),
      backgroundColor: '#ffffff',
      boxShadow: '0 12px 30px rgba(22,35,55,0.12)',
    },
  }, h('svg', {
    width: Math.round(size * 0.6),
    height: Math.round(size * 0.6),
    viewBox: '0 0 64 64',
    fill: 'none',
    xmlns: 'http://www.w3.org/2000/svg',
    style: { display: 'flex' },
  },
  h('path', { d: 'M20 12H34L27 52H13L20 12Z', fill: model.primaryColor }),
  h('path', { d: 'M27 52H54L46 38H30L27 52Z', fill: model.secondaryColor })));
}
