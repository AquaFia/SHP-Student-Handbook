// Shared roleplay identity. Not a security boundary on static hosting.
(function(){
 const key='shp.handbook.identity.v1', users=window.SHPStudents;
 function current(){const id=sessionStorage.getItem(key);return id && Object.hasOwn(users,id)?{id,...users[id]}:null;}
 window.SHPContext={current, login(password){const id=Object.keys(users).find(id=>users[id].password===password);if(!id)return false;sessionStorage.setItem(key,id);return true;},logout(){sessionStorage.removeItem(key);},canApp(name){const u=current();return !!u&&(u.master||!u.blockedApps.includes(name));},canRoom(id){const u=current();if(!u)return false;if(u.master)return true;if(u.blockedRooms.includes(id))return false;return !id.endsWith('-dorm')||id===u.id+'-dorm'||u.allowedRooms.includes(id);}};
})();
